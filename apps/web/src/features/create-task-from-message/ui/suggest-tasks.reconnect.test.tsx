import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiTaskDraft, CreateTaskRequest } from '@app/contracts';
import { aiRequestMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, renderWithApi, startTestSession } from '@/shared/lib/testing';
import { Conceal } from '@/shared/ui';
import { resetThreadDrafts } from '../model/task-drafts-store';
import { SuggestTasks } from './suggest-tasks';

/** "Suggest tasks" over a thread that no read has confirmed since a reconnect (UL-1128). */

const SLUG = 'team';
const CHANNEL = '0198e99f-5b4d-7b3f-b58f-0e675c876e01';
const ROOT = '0198e99f-5b4d-7b3f-b58f-0e675c876ec1';
const ANN = { id: '0198e99f-5b4d-4b3f-b58f-0e675c876ea1', name: 'Ann' };
const TASKS = `/api/workspaces/${SLUG}/projects/WEB/tasks`;
const drafts: AiTaskDraft[] = [1, 2, 3].map((n) => ({
  title: `Model title ${String(n)}`,
  // The browser gives the line break of a text field back as `\n`: no change of the person's.
  description: `Model text\r\nof ${String(n)}`,
  assigneeId: n === 1 ? ANN.id : null,
}));

let created: string[];
let asked: number;
let answerCreate: () => Response | Promise<Response>;
const ok = () =>
  HttpResponse.json(
    { key: `WEB-${String(created.length)}`, title: 'x', status: 'TODO', version: 1 },
    { status: 201 },
  );

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  startTestSession();
  resetThreadDrafts();
  created = [];
  asked = 0;
  answerCreate = ok;
  const answer = () => ({
    ...aiRequestMock('done'),
    id: `019a8f00-0000-7000-8000-000000000a0${String(asked)}`,
    kind: 'TASKS',
    result: { text: 'x', sufficient: true, citations: [], taskDrafts: drafts },
  });
  server.use(
    http.get(`/api/workspaces/${SLUG}/projects/WEB/assignees`, () => HttpResponse.json([ANN])),
    http.post('/api/ai/requests', () => {
      asked += 1;
      return HttpResponse.json(answer(), { status: 201 });
    }),
    http.get('/api/ai/requests/:id', () => HttpResponse.json(answer())),
    http.post(TASKS, async ({ request }) => {
      created.push(((await request.json()) as CreateTaskRequest).title);
      return answerCreate();
    }),
    http.patch(`${TASKS}/:key`, () => HttpResponse.json({})),
  );
});

async function openForm() {
  let set: (isHidden: boolean) => void = () => undefined;
  function Page() {
    const [isHidden, setIsHidden] = useState(false);
    set = setIsHidden;
    return (
      <>
        {/* jsdom loads no Tailwind, and what is hidden is the whole point here. */}
        <style>{'.invisible { visibility: hidden } .visible { visibility: visible }'}</style>
        <Conceal isConcealed={isHidden}>
          <SuggestTasks
            workspaceSlug={SLUG}
            channelId={CHANNEL}
            rootId={ROOT}
            projectKey="WEB"
            isOffered={!isHidden}
            isRefused={false}
            shownTo={null}
            onClosed={() => undefined}
          />
        </Conceal>
      </>
    );
  }
  renderWithApi(<Page />);
  fireEvent.click(screen.getByRole('button', { name: 'Suggest tasks' }));
  await waitFor(() => {
    expect(button('Create')).toBeEnabled();
  });
  return (isHidden: boolean) => {
    act(() => {
      set(isHidden);
    });
  };
}

const button = (name: string) => screen.getByRole('button', { name });
const row = (number: number) => screen.getByRole('group', { name: `Task ${String(number)}` });
const field = (number: number, name: 'Title' | 'Description') =>
  within(row(number)).getByLabelText<HTMLInputElement>(name);
const type = (number: number, name: 'Title' | 'Description', value: string) => {
  fireEvent.change(field(number, name), { target: { value } });
};
const assignee = (number: number) => within(row(number)).getByLabelText('Assignee');
const note = () => within(screen.getByRole('dialog')).getByText(/once the page has loaded again/);

describe('SuggestTasks over a hidden thread (UL-1128)', () => {
  it('hides what the model wrote, keeps what the person changed, and sends nothing', async () => {
    const hide = await openForm();
    type(1, 'Title', 'Mine');
    // Cleared, and typed back as it was.
    type(2, 'Title', '');
    type(2, 'Description', 'Something else');
    type(2, 'Description', 'Model text\nof 2');
    // Entered and left without a change; only the line break comes back as another one.
    fireEvent.focus(field(3, 'Description'));
    fireEvent.blur(field(3, 'Description'));
    fireEvent.click(within(row(3)).getByRole('checkbox'));
    expect(note()).toHaveClass('invisible');

    hide(true);
    expect(field(1, 'Title')).toBeVisible();
    expect(field(1, 'Description')).not.toBeVisible();
    expect(assignee(1)).not.toBeVisible();
    expect(field(2, 'Title')).toBeVisible();
    expect(field(2, 'Description')).toBeVisible();
    // A tick is no change of the text.
    expect(field(3, 'Title')).not.toBeVisible();
    expect(field(3, 'Description')).not.toBeVisible();
    expect(note()).not.toHaveClass('invisible');
    for (const name of ['Create', 'Suggest again']) {
      expect(button(name)).toBeDisabled();
      fireEvent.click(button(name));
    }
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(created).toEqual([]);
    expect(asked).toBe(1);

    hide(false);
    expect(field(3, 'Title')).toBeVisible();
    expect(field(3, 'Title')).toHaveValue('Model title 3');
    expect(assignee(1)).toBeVisible();
    type(2, 'Title', 'Second');
    fireEvent.click(button('Create'));
    await waitFor(() => {
      expect(created).toEqual(['Mine', 'Second']);
    });
  });

  it('remembers what was changed when the window is opened again', async () => {
    const hide = await openForm();
    type(1, 'Description', '');
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    fireEvent.click(button('Suggest tasks'));
    await waitFor(() => {
      expect(button('Create')).toBeEnabled();
    });
    hide(true);
    expect(field(1, 'Description')).toBeVisible();
    expect(field(1, 'Title')).not.toBeVisible();
  });

  it('ends a run after the task under way and keeps the rest', async () => {
    const hide = await openForm();
    const held = holdAnswer(ok);
    answerCreate = held.handler;
    fireEvent.click(button('Create'));
    await held.asked;
    hide(true);
    answerCreate = ok;
    held.answer();
    await waitFor(() => {
      expect(screen.getByText(/1 task created\. Not sent yet: 2\./)).toBeInTheDocument();
    });
    expect(created).toEqual(['Model title 1']);
    expect(within(row(1)).getByRole('link', { name: 'WEB-1' })).toBeVisible();

    hide(false);
    fireEvent.click(button('Create'));
    await waitFor(() => {
      expect(created).toEqual(['Model title 1', 'Model title 2', 'Model title 3']);
    });
  });

  it('does not send a task without an answer again', async () => {
    const hide = await openForm();
    answerCreate = () => HttpResponse.error();
    fireEvent.click(button('Create'));
    const again = await within(row(1)).findByRole('button', { name: 'Send again' });
    await waitFor(() => {
      expect(again).toBeEnabled();
    });
    hide(true);
    expect(again).toBeDisabled();
    hide(false);
    expect(again).toBeEnabled();
  });

  it.each([1, 2, 3, 4, 5, 6])(
    'shows only what may be shown and sends only what is offered, in any order (seed %i)',
    async (seed) => {
      let random = seed * 7919;
      const below = (n: number) => {
        random = (Math.imul(random, 1103515245) + 12345) & 0x7fffffff;
        return (random >> 8) % n;
      };
      const hide = await openForm();
      const typed = new Set<string>();
      let isHidden = false;
      let sent = 0;
      // Refused: each can be sent again.
      answerCreate = () =>
        HttpResponse.json(
          { statusCode: 422, code: 'common.validation_failed', message: '' },
          { status: 422 },
        );
      for (let step = 0; step < 30; step += 1) {
        const what = below(5);
        if (what === 0) {
          isHidden = !isHidden;
          hide(isHidden);
        } else if (what < 4) {
          const number = 1 + below(3);
          const name = below(2) === 0 ? 'Title' : 'Description';
          type(number, name, `Typed ${String(step)}`);
          typed.add(`${String(number)} ${name}`);
        } else {
          fireEvent.click(button('Create'));
          if (!isHidden) {
            sent += 3;
            await waitFor(() => {
              expect(created).toHaveLength(sent);
              expect(button('Create')).toBeEnabled();
            });
          }
        }
        await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
        expect(created).toHaveLength(sent);
        for (const number of [1, 2, 3]) {
          for (const name of ['Title', 'Description'] as const) {
            const isInView = getComputedStyle(field(number, name)).visibility !== 'hidden';
            expect(isInView).toBe(!isHidden || typed.has(`${String(number)} ${name}`));
          }
        }
      }
    },
    20_000,
  );
});

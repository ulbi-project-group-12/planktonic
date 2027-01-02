import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateTaskRequest } from '@app/contracts';
import { aiRequestMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, renderWithApi, startTestSession } from '@/shared/lib/testing';
import { Conceal } from '@/shared/ui';
import {
  dismissTask,
  getThreadDrafts,
  resetThreadDrafts,
  threadDraftsKey,
  withholdDrafts,
} from '../model/task-drafts-store';
import { SETTLED_PRESS_GUARD_MS } from './draft-task-row';
import { SuggestTasks } from './suggest-tasks';

/** "Checked, remove" for a row whose task may exist (UL-937). */

const SLUG = 'team';
const CHANNEL = '0198e99f-5b4d-7b3f-b58f-0e675c876e01';
const ROOT = '0198e99f-5b4d-7b3f-b58f-0e675c876ec1';
const KEY = threadDraftsKey(SLUG, ROOT);
const TASKS = `/api/workspaces/${SLUG}/projects/WEB/tasks`;

type Answer = () => Response | Promise<Response>;

let asked: number;
let titles: string[];
/** The answers to the next creations of a task, by its title; then it is created. */
let answers: Record<string, Answer[]>;
/** Every request of the page. */
let requests: string[];
let drafted: string[];
let answerDrafts: () => object;

const noAnswer: Answer = () => HttpResponse.error();
const refused =
  (status: number, code: string): Answer =>
  () =>
    HttpResponse.json({ statusCode: status, code, message: code, error: 'Error' }, { status });

const realNow = performance.now.bind(performance);
let settledMs = 0;
/** The pointer is ignored right after a run and a removal; this is somebody who has looked. */
const letSettle = () => {
  settledMs += SETTLED_PRESS_GUARD_MS;
};

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(performance, 'now').mockImplementation(() => realNow() + settledMs);
  startTestSession();
  resetThreadDrafts();
  asked = 0;
  titles = [];
  answers = {};
  requests = [];
  drafted = ['One', 'Two', 'Three'];
  answerDrafts = () => ({
    ...aiRequestMock('done'),
    id: `019a8f00-0000-7000-8000-000000000a0${String(asked)}`,
    kind: 'TASKS',
    result: {
      text: 'x',
      sufficient: true,
      citations: [],
      taskDrafts: drafted.map((title) => ({ title, description: '', assigneeId: null })),
    },
  });
  server.events.on('request:start', ({ request }) => {
    requests.push(`${request.method} ${new URL(request.url).pathname}`);
  });
  server.use(
    http.get(`/api/workspaces/${SLUG}/projects/WEB/assignees`, () => HttpResponse.json([])),
    http.post('/api/ai/requests', () => {
      asked += 1;
      return HttpResponse.json(answerDrafts(), { status: 201 });
    }),
    http.get('/api/ai/requests/:id', () => HttpResponse.json(answerDrafts())),
    http.post(TASKS, async ({ request }) => {
      const { title } = (await request.json()) as CreateTaskRequest;
      titles.push(title);
      return (
        answers[title]?.shift()?.() ??
        HttpResponse.json(
          { key: `WEB-${String(titles.length)}`, title, status: 'TODO', version: 1 },
          { status: 201 },
        )
      );
    }),
  );
});

afterEach(() => {
  server.events.removeAllListeners();
  vi.restoreAllMocks();
});

const user = userEvent.setup();
const button = (name: string) => screen.getByRole('button', { name });
const row = (number: number) => screen.getByRole('group', { name: `Task ${String(number)}` });
const noRow = (number: number) => screen.queryByRole('group', { name: `Task ${String(number)}` });
const inRow = (number: number, name: string) => within(row(number)).getByRole('button', { name });
const sendAgain = (number: number) =>
  within(row(number)).queryByRole('button', { name: 'Send again' });
const remove = (number: number) => inRow(number, 'Checked, remove');
const status = () => document.querySelector<HTMLElement>('[data-slot="ai-drafts-status"]');
const untick = (number: number) => user.click(within(row(number)).getByRole('checkbox'));

let hide: (isHidden: boolean) => void;
function Page() {
  const [isHidden, setIsHidden] = useState(false);
  hide = (next) => {
    act(() => {
      setIsHidden(next);
    });
  };
  return (
    <Conceal isConcealed={isHidden}>
      <SuggestTasks
        workspaceSlug={SLUG}
        channelId={CHANNEL}
        rootId={ROOT}
        projectKey="WEB"
        isOffered
        isRefused={false}
        shownTo={null}
        onClosed={() => undefined}
      />
    </Conceal>
  );
}

const reopen = async () => {
  await user.click(button('Suggest tasks'));
  await screen.findByRole('dialog');
};
const close = async () => {
  await user.keyboard('{Escape}');
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
};
const openForm = async () => {
  renderWithApi(<Page />);
  await reopen();
  await waitFor(() => {
    expect(button('Create')).toBeEnabled();
  });
};
/** Presses "Create" until `count` rows wait for a check: a run stops at the first of them. */
const loseAnswers = async (count: number) => {
  for (let lost = 1; lost <= count; lost += 1) {
    await user.click(button('Create'));
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Checked, remove' })).toHaveLength(lost);
      expect(getThreadDrafts(KEY)?.run).toBeNull();
    });
  }
  letSettle();
};
/** Opens the form and loses the answer to the first task. */
const openWithLostAnswer = async () => {
  answers.One = [noAnswer];
  await openForm();
  await loseAnswers(1);
};
const pause = (ms = 30) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

describe('"Checked, remove"', () => {
  it('sends no request and removes only that row; the others go on', async () => {
    await openWithLostAnswer();
    expect(remove(1)).toHaveAccessibleDescription(
      '“Checked, remove” takes only this row out of the window. If the task was created, it stays in the project.',
    );
    await user.type(within(row(2)).getByLabelText('Title'), ' mine');
    const before = [...requests];

    await user.click(remove(1));
    expect(noRow(1)).not.toBeInTheDocument();
    expect(within(row(2)).getByLabelText('Title')).toHaveValue('Two mine');
    expect(row(3)).toBeInTheDocument();
    expect(status()).toHaveTextContent(
      /^Rows removed here: 1; no task was deleted\. Not sent yet: 2\.$/,
    );
    await pause();
    expect(requests).toEqual(before);

    letSettle();
    await user.click(button('Create'));
    expect(
      await screen.findByText(
        '2 tasks created. Rows removed here: 1; no task was deleted.',
        undefined,
        { timeout: 4000 },
      ),
    ).toBeInTheDocument();
    expect(titles).toEqual(['One', 'Two mine', 'Three']);
    expect(asked).toBe(1);
  });

  it.each(['{Enter}', ' '])('is reached with Tab and pressed with "%s"', async (key) => {
    await openWithLostAnswer();
    sendAgain(1)?.focus();
    await user.tab();
    expect(remove(1)).toHaveFocus();
    // Pressed twice: the second one presses nothing.
    await user.keyboard(key + key);
    expect(noRow(1)).not.toBeInTheDocument();
    expect(row(2)).toHaveFocus();
    expect(within(row(2)).getByRole('checkbox')).toBeChecked();
    // One live region says so, and the one of the row has gone with it.
    const regions = screen.getAllByRole('status');
    expect(regions.filter((region) => region.textContent.includes('removed here'))).toEqual([
      status(),
    ]);
    expect(regions.some((region) => region.textContent.includes('may have been'))).toBe(false);
    await user.tab();
    expect(within(row(2)).getByRole('checkbox')).toHaveFocus();
    expect(titles).toEqual(['One']);
  });

  it('moves the focus past the rows removed before, and to the status after the last one', async () => {
    answers = { One: [noAnswer], Two: [noAnswer], Three: [noAnswer] };
    await openForm();
    await loseAnswers(3);
    await user.click(remove(1));
    expect(row(2)).toHaveFocus();
    letSettle();
    await user.click(remove(2));
    expect(row(3)).toHaveFocus();
    letSettle();
    await user.click(remove(3));
    expect(status()).toHaveFocus();
    expect(status()).toHaveTextContent(/^Rows removed here: 3; no task was deleted\.$/);
    expect(button('Create')).toBeDisabled();
  });

  it('takes one row for a double tap, and not what has moved under the finger', async () => {
    answers = { One: [noAnswer], Two: [noAnswer] };
    await openForm();
    await loseAnswers(2);
    await user.click(remove(1));
    await user.click(remove(2));
    await user.click(sendAgain(2)!);
    await user.click(within(row(3)).getByRole('checkbox'));
    await user.click(button('Suggest again'));
    await pause();
    expect(row(2)).toBeInTheDocument();
    expect(within(row(3)).getByRole('checkbox')).toBeChecked();
    expect(titles).toEqual(['One', 'Two']);
    expect(asked).toBe(1);

    letSettle();
    await user.click(remove(2));
    expect(noRow(2)).not.toBeInTheDocument();
  });

  it('is not pressed by the second tap of the one that began the run', async () => {
    answers.One = [noAnswer];
    await openForm();
    // The clock stands still: the answer is instant.
    vi.mocked(performance.now).mockImplementation(() => 1000);
    await user.click(button('Create'));
    await user.click(await screen.findByRole('button', { name: 'Checked, remove' }));
    expect(row(1)).toBeInTheDocument();
  });

  it('does nothing while tasks are being created', async () => {
    await openWithLostAnswer();
    const held = holdAnswer(() => HttpResponse.error());
    answers.Two = [held.handler];
    const before = remove(1);
    await user.click(button('Create'));
    await held.asked;
    expect(before).toBeDisabled();
    fireEvent.click(before);
    const id = getThreadDrafts(KEY)!.edited!.requestId;
    expect(dismissTask(KEY, id, 0)).toBe(false);
    expect(row(1)).toBeInTheDocument();
    held.answer();
    await waitFor(() => {
      expect(before).toBeEnabled();
    });
  });

  it('wins over "Send again" pressed just before it', async () => {
    await openWithLostAnswer();
    // The form is checked before the send begins, and the second press comes meanwhile.
    fireEvent.click(sendAgain(1)!);
    fireEvent.click(remove(1));
    await pause();
    expect(noRow(1)).not.toBeInTheDocument();
    expect(titles).toEqual(['One']);
    expect(getThreadDrafts(KEY)?.run).toBeNull();
  });

  it('takes only a row that waits for a check, of the list on screen', async () => {
    await openWithLostAnswer();
    const id = getThreadDrafts(KEY)!.edited!.requestId;
    expect(dismissTask(KEY, id, 1)).toBe(false);
    expect(dismissTask(KEY, 'another list', 0)).toBe(false);
    expect(dismissTask(KEY, id, 0)).toBe(true);
    expect(dismissTask(KEY, id, 0)).toBe(false);
  });

  it('is off while the thread is hidden', async () => {
    await openWithLostAnswer();
    hide(true);
    expect(remove(1)).toBeDisabled();
    fireEvent.click(remove(1));
    hide(false);
    expect(remove(1)).toBeEnabled();
  });
});

describe('the drafts after a removal', () => {
  it('are dropped with the window once nothing is left', async () => {
    drafted = ['One'];
    await openWithLostAnswer();
    await user.click(remove(1));
    await close();
    expect(getThreadDrafts(KEY)).toBeUndefined();
    await reopen();
    expect(await screen.findByLabelText('Title')).toHaveValue('One');
    expect(asked).toBe(2);
  });

  it('are kept while a task waits to be created, and the removed row does not come back', async () => {
    await openWithLostAnswer();
    await user.click(remove(1));
    await close();
    await reopen();
    expect(await screen.findByRole('group', { name: 'Task 2' })).toBeInTheDocument();
    expect(noRow(1)).not.toBeInTheDocument();
    expect(asked).toBe(1);
  });

  it('are kept while an unticked row has words of the person and no task is known', async () => {
    drafted = ['One', 'Two'];
    await openWithLostAnswer();
    await user.type(within(row(2)).getByLabelText('Title'), ' mine');
    await untick(2);
    await user.click(remove(1));
    await close();
    await reopen();
    await waitFor(() => {
      expect(within(row(2)).getByLabelText('Title')).toHaveValue('Two mine');
    });
    expect(asked).toBe(1);
  });

  it('are kept for the words in an unticked row although another task was created', async () => {
    answers.One = [noAnswer];
    await openForm();
    await user.type(within(row(3)).getByLabelText('Description'), 'mine');
    await untick(3);
    await loseAnswers(1);
    await user.click(button('Create'));
    await screen.findByText('1 task created. No answer: 1.');
    letSettle();
    await user.click(remove(1));
    await close();
    await reopen();
    await waitFor(() => {
      expect(within(row(3)).getByLabelText('Description')).toHaveValue('mine');
    });
    expect(asked).toBe(1);
  });

  it('are dropped as before when every kept task was created and nothing was removed', async () => {
    drafted = ['One', 'Two'];
    await openForm();
    await user.type(within(row(2)).getByLabelText('Title'), ' mine');
    await untick(2);
    await user.click(button('Create'));
    await screen.findByText('1 task created.');
    await close();
    expect(getThreadDrafts(KEY)).toBeUndefined();
  });

  it('are dropped when the rows left are unticked and untouched', async () => {
    drafted = ['One', 'Two'];
    await openWithLostAnswer();
    await untick(2);
    await user.click(remove(1));
    await close();
    expect(getThreadDrafts(KEY)).toBeUndefined();
  });

  it('do not take the removed row over into new suggestions', async () => {
    await openWithLostAnswer();
    await user.click(remove(1));
    letSettle();
    expect(screen.queryByText(/need checking stay/)).not.toBeInTheDocument();
    drafted = ['New'];
    await user.click(button('Suggest again'));
    await waitFor(() => {
      expect(within(row(1)).getByLabelText('Title')).toHaveValue('New');
    });
    expect(screen.getAllByRole('group')).toHaveLength(1);
    expect(within(row(1)).getByRole('checkbox')).toBeChecked();
  });

  it('do not bring back a row removed while the new ones are asked for', async () => {
    await openWithLostAnswer();
    const held = holdAnswer(() => {
      asked += 1;
      return HttpResponse.json(answerDrafts(), { status: 201 });
    });
    server.use(http.post('/api/ai/requests', held.handler, { once: true }));
    drafted = ['New'];
    await user.click(button('Suggest again'));
    await held.asked;
    await user.click(remove(1));
    expect(noRow(1)).not.toBeInTheDocument();
    held.answer();
    await waitFor(() => {
      expect(within(row(1)).getByLabelText('Title')).toHaveValue('New');
    });
    expect(screen.getAllByRole('group')).toHaveLength(1);
  });

  it('tell nothing of the removed row when access is lost', async () => {
    await openWithLostAnswer();
    await user.type(within(row(1)).getByLabelText('Title'), ' mine');
    await user.click(remove(1));
    expect(withholdDrafts(KEY)).toMatchObject({ typed: [], unknown: 0, toCheck: [] });
    const { requestId, mayRepeat } = getThreadDrafts(KEY)!;
    // The same answer read again would offer the removed row as a new one.
    expect({ requestId, mayRepeat }).toEqual({ requestId: null, mayRepeat: false });
  });
});

describe('a repeat that is refused', () => {
  it.each([
    ['403 task.write_forbidden', refused(403, 'task.write_forbidden')],
    ['a bare 403', () => new HttpResponse(null, { status: 403 })],
    ['a bare 404', () => new HttpResponse(null, { status: 404 })],
  ])('is not offered again after %s, and the drafts can be let go', async (_name, answer) => {
    drafted = ['One'];
    answers['One!'] = [noAnswer, answer];
    await openForm();
    await user.type(within(row(1)).getByLabelText('Title'), '!');
    await loseAnswers(1);
    await user.click(sendAgain(1)!);
    await waitFor(() => {
      expect(within(row(1)).getByRole('status')).toHaveTextContent(
        /may have been created\. Check the project’s tasks\. Open the tasks The repeat didn’t go through/,
      );
    });
    expect(sendAgain(1)).not.toBeInTheDocument();
    expect(within(row(1)).getByLabelText('Title')).toHaveValue('One!');
    expect(titles).toHaveLength(2);

    letSettle();
    await user.click(remove(1));
    await close();
    expect(getThreadDrafts(KEY)).toBeUndefined();
  });

  it.each([
    [409, 'task.version_conflict'],
    [422, 'common.validation_failed'],
    [429, 'request.rate_limited'],
  ])('can be sent again after %i', async (code, name) => {
    drafted = ['One'];
    answers.One = [noAnswer, refused(code, name)];
    await openForm();
    await loseAnswers(1);
    await user.click(sendAgain(1)!);
    await waitFor(() => {
      expect(within(row(1)).getByRole('status')).toHaveTextContent('The repeat didn’t go through');
    });
    expect(sendAgain(1)).toBeEnabled();
  });

  it('is not offered after a refusal of another row, until a task is created', async () => {
    answers = { One: [noAnswer], Two: [refused(403, 'task.write_forbidden')] };
    await openForm();
    await untick(3);
    await loseAnswers(1);
    await user.click(button('Create'));
    await screen.findByText('No tasks confirmed yet. Not created: 1. No answer: 1.');
    expect(sendAgain(1)).not.toBeInTheDocument();
    expect(remove(1)).toBeEnabled();

    await user.click(button('Create'));
    await screen.findByText('1 task created. No answer: 1.');
    expect(sendAgain(1)).toBeEnabled();
  });

  it('is not offered for the other rows when the refused one is removed', async () => {
    drafted = ['One', 'Two'];
    answers = { One: [noAnswer, refused(403, 'task.write_forbidden')], Two: [noAnswer] };
    await openForm();
    await loseAnswers(2);
    await user.click(sendAgain(1)!);
    await waitFor(() => {
      expect(sendAgain(2)).not.toBeInTheDocument();
      expect(remove(1)).toBeEnabled();
    });
    letSettle();
    await user.click(remove(1));
    expect(sendAgain(2)).not.toBeInTheDocument();
    expect(remove(2)).toBeEnabled();

    // The api has answered for the thread: the refusal may have passed.
    letSettle();
    await user.click(button('Suggest again'));
    await waitFor(() => {
      expect(screen.getAllByRole('group')).toHaveLength(3);
    });
    expect(sendAgain(1)).toBeEnabled();
  });

  it('can be sent once more when the window is opened again', async () => {
    drafted = ['One'];
    const refuse = refused(403, 'task.write_forbidden');
    answers.One = [noAnswer, refuse, refuse];
    await openForm();
    await loseAnswers(1);
    for (const sent of [2, 3]) {
      await user.click(sendAgain(1)!);
      await waitFor(() => {
        expect(titles).toHaveLength(sent);
        expect(sendAgain(1)).not.toBeInTheDocument();
        expect(remove(1)).toBeEnabled();
      });
      await close();
      await reopen();
      await waitFor(() => {
        expect(sendAgain(1)).toBeEnabled();
      });
      letSettle();
    }
    // Opening it has sent nothing.
    expect(titles).toHaveLength(3);
    expect(asked).toBe(1);
    await user.click(sendAgain(1)!);
    expect(await screen.findByText('1 task created.')).toBeInTheDocument();
  });
});

it('says "nothing was sent" only when nothing left, whatever the connection did later', async () => {
  drafted = ['One'];
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  await openForm();
  await user.click(button('Create'));
  await waitFor(() => {
    expect(within(row(1)).getByRole('status')).toHaveTextContent('nothing was sent');
  });
  expect(titles).toEqual([]);

  // There for a moment, and gone again before the answer.
  online.mockReturnValue(true);
  answers.One = [
    () => {
      online.mockReturnValue(false);
      return HttpResponse.error();
    },
  ];
  await user.click(button('Create'));
  await waitFor(() => {
    expect(within(row(1)).getByRole('status')).toHaveTextContent('may have been created');
  });
  expect(within(row(1)).getByRole('status')).not.toHaveTextContent('nothing was sent');
  expect(navigator.onLine).toBe(false);
  expect(titles).toEqual(['One']);
});

import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { TaskView } from './task-view';

const SLUG = 'task-planning';
const KEY = 'WEB';
const URL = `/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`;

const taskBody = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  key: 'WEB-12',
  number: 12,
  title: 'Plan the release',
  description: '',
  status: 'TODO',
  column: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea1', name: 'To do', category: 'TODO' },
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
  assignee: null,
  version: 4,
  createdAt: '2026-11-30T14:05:00.000Z',
  priority: 'MEDIUM',
  dueAt: null as string | null,
  blockedReason: null,
  sourceMessage: null,
};

/** What a later GET shows after this PATCH answer: the saved task, or the current one of a 409. */
async function storedAfter(answer: Response, before: object): Promise<object> {
  if (answer.ok) return (await answer.clone().json()) as object;
  if (answer.status !== 409) return before;
  return ((await answer.clone().json()) as { task: object }).task;
}

function useTaskApi(
  body: typeof taskBody,
  onPatch: (patch: Record<string, unknown>) => Response | Promise<Response>,
) {
  let stored: object = body;
  server.use(
    http.get(URL, () => HttpResponse.json(stored)),
    // The card's status field (UL-280) lists the project columns next to these pickers.
    // The history tab (UL-282) next to the card stays empty here.
    http.get(`${URL}/events`, () => HttpResponse.json({ events: [], nextCursor: null })),
    http.get(`/api/workspaces/${SLUG}/projects/${KEY}/columns`, () =>
      HttpResponse.json([body.column]),
    ),
    http.patch(URL, async ({ request }) => {
      const answer = await onPatch((await request.json()) as Record<string, unknown>);
      stored = await storedAfter(answer, stored);
      return answer;
    }),
  );
}

const view = <TaskView workspaceSlug={SLUG} projectKey={KEY} taskKey="WEB-12" />;

describe('task priority and deadline in the card (UL-279)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('picks a priority and sends it with the version the card shows', async () => {
    const patches: Record<string, unknown>[] = [];
    useTaskApi(taskBody, (patch) => {
      patches.push(patch);
      return HttpResponse.json({ ...taskBody, priority: patch.priority, version: 5 });
    });

    renderWithApi(view);
    const trigger = await screen.findByRole('button', { name: 'Priority' });
    expect(trigger).toHaveTextContent('Medium');
    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole('option', { name: 'Urgent' }));

    await waitFor(() => {
      expect(patches).toEqual([{ version: 4, priority: 'URGENT' }]);
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Priority' })).toHaveTextContent('Urgent');
    });
  });

  it('sets a deadline from the local picker as a UTC instant and removes it', async () => {
    const patches: Record<string, unknown>[] = [];
    let current = { ...taskBody };
    useTaskApi(taskBody, (patch) => {
      patches.push(patch);
      current = { ...current, dueAt: patch.dueAt as string | null, version: current.version + 1 };
      return HttpResponse.json(current);
    });

    renderWithApi(view);
    expect(await screen.findByText('No due date')).toBeInTheDocument();
    const input = screen.getByLabelText('Due');
    fireEvent.change(input, { target: { value: '2099-12-20T18:30' } });
    fireEvent.blur(input);

    await waitFor(() => {
      expect(patches[0]).toEqual({
        version: 4,
        dueAt: new Date(2099, 11, 20, 18, 30).toISOString(),
      });
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => {
      expect(patches[1]).toEqual({ version: 5, dueAt: null });
    });
    expect(await screen.findByText('No due date')).toBeInTheDocument();
  });

  it('removes the deadline when focus goes from an edited picker to Remove, saving no draft', async () => {
    const patches: Record<string, unknown>[] = [];
    const dueAt = new Date(2099, 11, 20, 18, 30).toISOString();
    let current = { ...taskBody, dueAt: dueAt as string | null };
    useTaskApi(current, (patch) => {
      patches.push(patch);
      current = { ...current, dueAt: patch.dueAt as string | null, version: current.version + 1 };
      return HttpResponse.json(current);
    });

    renderWithApi(view);
    const input = await screen.findByLabelText('Due');
    await waitFor(() => {
      expect(input).toHaveValue('2099-12-20T18:30');
    });
    fireEvent.change(input, { target: { value: '2099-12-21T09:00' } });
    const remove = screen.getByRole('button', { name: 'Remove' });
    fireEvent.blur(input, { relatedTarget: remove });
    await userEvent.click(remove);

    await waitFor(() => {
      expect(patches).toEqual([{ version: 4, dueAt: null }]);
    });
    expect(await screen.findByText('No due date')).toBeInTheDocument();
  });

  it('keeps the deadline and says so when the picker holds a half-typed date', async () => {
    const patches: Record<string, unknown>[] = [];
    const dueAt = new Date(2099, 11, 20, 18, 30).toISOString();
    useTaskApi({ ...taskBody, dueAt }, (patch) => {
      patches.push(patch);
      return HttpResponse.json({});
    });

    renderWithApi(view);
    const input = await screen.findByLabelText('Due');
    await waitFor(() => {
      expect(input).toHaveValue('2099-12-20T18:30');
    });
    // A browser reports a partly cleared datetime-local as '' with badInput; jsdom has no such
    // state, so the validity is stubbed.
    Object.defineProperty(input, 'validity', { value: { badInput: true }, configurable: true });
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);

    expect(
      await screen.findByText('This date and time can’t be saved. Check it and try again.'),
    ).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(patches).toEqual([]);
  });

  it('marks a past deadline as overdue with text, not color alone', async () => {
    useTaskApi({ ...taskBody, dueAt: '2020-01-01T09:00:00.000Z' }, () => HttpResponse.json({}));

    renderWithApi(view);
    expect(await screen.findByText('Overdue')).toBeInTheDocument();
  });

  it('does not mark a done task overdue', async () => {
    useTaskApi({ ...taskBody, status: 'DONE', dueAt: '2020-01-01T09:00:00.000Z' }, () =>
      HttpResponse.json({}),
    );

    renderWithApi(view);
    await screen.findByRole('heading', { name: 'Plan the release' });
    expect(screen.queryByText('Overdue')).not.toBeInTheDocument();
  });

  it('shows the current task after a conflicting 409 and keeps the choice to retry', async () => {
    const fresh = { ...taskBody, priority: 'LOW', version: 7 };
    useTaskApi(taskBody, () =>
      HttpResponse.json(
        {
          statusCode: 409,
          code: 'task.version_conflict',
          message: 'The task has been changed by someone else',
          error: 'Conflict',
          task: fresh,
        },
        { status: 409 },
      ),
    );

    renderWithApi(view);
    await userEvent.click(await screen.findByRole('button', { name: 'Priority' }));
    await userEvent.click(screen.getByRole('option', { name: 'High' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Priority' })).toHaveTextContent('Low');
    });
    expect(await screen.findByText('Someone else changed the task')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('still merges over a 409 of an api rolled back to before the blocked reason (UL-304)', async () => {
    const patches: Record<string, unknown>[] = [];
    const older: Partial<typeof taskBody> = { ...taskBody };
    delete older.blockedReason;
    useTaskApi(taskBody, (patch) => {
      patches.push(patch);
      // Only other fields changed: the choice is sent again at the newer version.
      return patches.length === 1
        ? HttpResponse.json(
            {
              statusCode: 409,
              code: 'task.version_conflict',
              message: 'The task has been changed by someone else',
              error: 'Conflict',
              task: { ...older, title: 'Renamed', version: 7 },
            },
            { status: 409 },
          )
        : HttpResponse.json({ ...taskBody, priority: 'HIGH', version: 8 });
    });

    renderWithApi(view);
    await userEvent.click(await screen.findByRole('button', { name: 'Priority' }));
    await userEvent.click(screen.getByRole('option', { name: 'High' }));

    await waitFor(() => {
      expect(patches).toEqual([
        { version: 4, priority: 'HIGH' },
        { version: 7, priority: 'HIGH' },
      ]);
    });
  });
});

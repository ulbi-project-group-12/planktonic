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
  sourceMessage: null,
};

function useTaskApi(
  body: typeof taskBody,
  onPatch: (patch: Record<string, unknown>) => Response | Promise<Response>,
) {
  server.use(
    http.get(URL, () => HttpResponse.json(body)),
    // The card's status field (UL-280) lists the project columns next to these pickers.
    http.get(`/api/workspaces/${SLUG}/projects/${KEY}/columns`, () =>
      HttpResponse.json([body.column]),
    ),
    http.patch(URL, async ({ request }) =>
      onPatch((await request.json()) as Record<string, unknown>),
    ),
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
});

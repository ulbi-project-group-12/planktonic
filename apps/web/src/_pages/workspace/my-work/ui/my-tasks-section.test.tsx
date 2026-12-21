import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import type { MyTask } from '@app/contracts';
import { taskKeys } from '@/entities/task';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { MyTasksSection } from './my-tasks-section';

const SLUG = 'team';

function task(key: string, title: string, projectName: string): MyTask {
  const [projectKey, number] = key.split('-') as [string, string];
  return {
    id: `00000000-0000-7000-8000-00000000${number.padStart(4, '0')}`,
    key,
    number: Number(number),
    title,
    status: 'TODO',
    column: { id: '00000000-0000-7000-8000-0000000000c1', name: 'To do', category: 'TODO' },
    priority: 'HIGH',
    dueAt: null,
    project: { key: projectKey, name: projectName },
  };
}

function refuse(status: number) {
  server.use(
    http.get(`*/api/workspaces/${SLUG}/my-tasks`, () =>
      HttpResponse.json(
        { statusCode: status, code: 'workspace.not_found', message: 'Workspace not found' },
        { status },
      ),
    ),
  );
}

const failures = [
  ['a server error', () => HttpResponse.json(null, { status: 500 })],
  ['a network error', () => HttpResponse.error()],
] as const;

function serve(tasks: MyTask[]) {
  server.use(http.get(`*/api/workspaces/${SLUG}/my-tasks`, () => HttpResponse.json(tasks)));
}

describe('MyTasksSection (UL-310)', () => {
  it('groups the tasks by project and links each key into the task card', async () => {
    serve([
      task('API-1', 'Api task', 'API project'),
      task('WEB-1', 'Web task', 'Website'),
      task('WEB-2', 'Second web task', 'Website'),
    ]);
    renderWithApi(<MyTasksSection workspaceSlug={SLUG} />);

    expect(await screen.findByText('API project')).toBeInTheDocument();
    expect(screen.getByText('Website')).toBeInTheDocument();
    expect(screen.getByText('Api task')).toBeInTheDocument();
    expect(screen.getByText('Web task')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'WEB-2' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/projects/WEB/tasks/WEB-2`,
    );
  });

  it('shows the status, the priority and the due date of each task', async () => {
    serve([
      { ...task('WEB-1', 'Dated', 'Website'), status: 'REVIEW', dueAt: '2099-12-20T15:00:00.000Z' },
      { ...task('WEB-2', 'Undated', 'Website'), priority: 'LOW' },
    ]);
    renderWithApi(<MyTasksSection workspaceSlug={SLUG} />);

    const dated = within((await screen.findByText('Dated')).closest<HTMLElement>('[role="row"]')!);
    expect(dated.getByText('Review')).toBeInTheDocument();
    expect(dated.getByText('High')).toBeInTheDocument();
    expect(dated.getByText(/2099/)).toHaveAttribute('datetime', '2099-12-20T15:00:00.000Z');
    const undated = within(screen.getByText('Undated').closest<HTMLElement>('[role="row"]')!);
    expect(undated.getByText('To do')).toBeInTheDocument();
    expect(undated.getByText('Low')).toBeInTheDocument();
    expect(undated.getByText('No due date')).toBeInTheDocument();
  });

  it.each([404, 403])('drops the loaded tasks when a refetch answers %i', async (status) => {
    serve([task('WEB-1', 'Secret task', 'Website')]);
    const { queryClient } = renderWithApi(<MyTasksSection workspaceSlug={SLUG} />);
    expect(await screen.findByText('Secret task')).toBeInTheDocument();

    refuse(status);
    await act(() => queryClient.invalidateQueries({ queryKey: taskKeys.mine(SLUG) }));

    expect(await screen.findByText('Workspace not found')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'All workspaces' })).toHaveAttribute(
      'href',
      '/workspaces',
    );
    expect(screen.queryByText('Secret task')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it.each(
    [404, 403].flatMap((status) =>
      failures.map(([name, answer]) => [status, name, answer] as const),
    ),
  )(
    'keeps the tasks hidden when %i is followed by %s, until a read succeeds',
    async (status, _, answer) => {
      serve([task('WEB-1', 'Secret task', 'Website')]);
      const { queryClient } = renderWithApi(<MyTasksSection workspaceSlug={SLUG} />);
      expect(await screen.findByText('Secret task')).toBeInTheDocument();
      refuse(status);
      await act(() => queryClient.invalidateQueries({ queryKey: taskKeys.mine(SLUG) }));
      expect(await screen.findByText('Workspace not found')).toBeInTheDocument();

      server.use(http.get(`*/api/workspaces/${SLUG}/my-tasks`, answer));
      await act(() => queryClient.invalidateQueries({ queryKey: taskKeys.mine(SLUG) }));

      expect(await screen.findByText('Couldn’t load your tasks.')).toBeInTheDocument();
      expect(screen.queryByText('Secret task')).not.toBeInTheDocument();

      serve([task('WEB-1', 'Secret task', 'Website')]);
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText('Secret task')).toBeInTheDocument();
    },
  );

  it.each(failures)('keeps the loaded tasks under a warning after %s alone', async (_, answer) => {
    serve([task('WEB-1', 'My task', 'Website')]);
    const { queryClient } = renderWithApi(<MyTasksSection workspaceSlug={SLUG} />);
    expect(await screen.findByText('My task')).toBeInTheDocument();

    server.use(http.get(`*/api/workspaces/${SLUG}/my-tasks`, answer));
    await act(() => queryClient.invalidateQueries({ queryKey: taskKeys.mine(SLUG) }));

    expect(await screen.findByText('Couldn’t refresh your tasks')).toBeInTheDocument();
    expect(screen.getByText('My task')).toBeInTheDocument();
  });

  it('says so when nothing is assigned', async () => {
    serve([]);
    renderWithApi(<MyTasksSection workspaceSlug={SLUG} />);
    expect(await screen.findByText(/No open tasks assigned to you/)).toBeInTheDocument();
  });

  it('offers a retry when the list fails to load', async () => {
    server.use(http.get(`*/api/workspaces/${SLUG}/my-tasks`, () => HttpResponse.error()));
    renderWithApi(<MyTasksSection workspaceSlug={SLUG} />);
    expect(await screen.findByText('Couldn’t load your tasks.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});

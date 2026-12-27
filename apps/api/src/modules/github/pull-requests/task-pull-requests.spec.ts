// UL-333: who is told that the pull requests of a task changed and what the card is answered. The
// queries, the access table and the sockets are in test/integration/task-pull-requests.int-spec.ts.
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../../core/access/access.service.js';
import type { RealtimePublisher } from '../../../core/realtime/realtime-publisher.js';
import type { TasksService } from '../../tasks/tasks.service.js';
import { TaskPullRequestsNotifier } from './task-pull-requests.notifier.js';
import type { SignalTask, TaskPullRequestsRepository } from './task-pull-requests.repository.js';
import { TaskPullRequestsService } from './task-pull-requests.service.js';

const CONNECTION = { projectId: 'project', projectRepoId: 'connection' };

function notifier(numbers: number[] = [1, 2]) {
  const findSignalTasks = vi.fn(() =>
    Promise.resolve(
      numbers.map((number): SignalTask => ({ number, projectKey: 'WEB', workspaceSlug: 'acme' })),
    ),
  );
  const findProject = vi.fn((): Promise<{ key: string; workspace: { slug: string } } | null> =>
    Promise.resolve({ key: 'WEB', workspace: { slug: 'acme' } }),
  );
  const listRepoViewerIds = vi.fn(() => Promise.resolve(['ann', 'ben']));
  const publishToUsers = vi.fn();
  const service = new TaskPullRequestsNotifier(
    { findSignalTasks, findProject } as unknown as TaskPullRequestsRepository,
    { listRepoViewerIds } as unknown as AccessService,
    { publishToUsers } as unknown as RealtimePublisher,
  );
  return { service, findProject, findSignalTasks, listRepoViewerIds, publishToUsers };
}

describe('TaskPullRequestsNotifier (UL-333)', () => {
  it('sends one signal for all the tasks, to those who see the repository now', async () => {
    const { service, findSignalTasks, listRepoViewerIds, publishToUsers } = notifier();
    await service.changed(CONNECTION, ['pr-1', 'pr-2'], ['gone']);
    expect(findSignalTasks).toHaveBeenCalledExactlyOnceWith('project', ['pr-1', 'pr-2'], ['gone']);
    expect(listRepoViewerIds).toHaveBeenCalledExactlyOnceWith('connection');
    expect(publishToUsers).toHaveBeenCalledExactlyOnceWith(
      ['ann', 'ben'],
      'task:pull-requests:changed',
      { workspaceSlug: 'acme', projectKey: 'WEB', taskKeys: ['WEB-1', 'WEB-2'] },
    );
  });

  it('asks nothing when nothing changed, and nobody when no task is linked', async () => {
    const quiet = notifier();
    await quiet.service.changed(CONNECTION, [], ['task']);
    expect(quiet.findSignalTasks).not.toHaveBeenCalled();
    const unlinked = notifier([]);
    await unlinked.service.changed(CONNECTION, ['pr-1']);
    expect(unlinked.listRepoViewerIds).not.toHaveBeenCalled();
    expect(unlinked.publishToUsers).not.toHaveBeenCalled();
  });

  it('names no task when it is not known which ones changed', async () => {
    const { service, findProject, listRepoViewerIds, publishToUsers } = notifier();
    await service.allChanged(CONNECTION);
    expect(findProject).toHaveBeenCalledExactlyOnceWith('project');
    expect(listRepoViewerIds).toHaveBeenCalledExactlyOnceWith('connection');
    expect(publishToUsers).toHaveBeenCalledExactlyOnceWith(
      ['ann', 'ben'],
      'task:pull-requests:changed',
      { workspaceSlug: 'acme', projectKey: 'WEB', taskKeys: null },
    );
    findProject.mockResolvedValueOnce(null);
    await service.allChanged(CONNECTION);
    expect(publishToUsers).toHaveBeenCalledOnce();
  });

  it('fails without the text of a database error', async () => {
    const { service, findSignalTasks } = notifier();
    findSignalTasks.mockRejectedValueOnce(new TypeError('values: secret'));
    await expect(service.changed(CONNECTION, ['pr-1'])).rejects.toThrow(/^[^:]*: TypeError$/);
  });
});

const row = (number: number, change: object = {}) => ({
  source: 'TITLE',
  drives: true,
  manual: false,
  pullRequest: {
    projectRepoId: 'connection',
    number,
    title: 'Login',
    url: `https://github.com/acme/web/pull/${String(number)}`,
    authorLogin: 'octocat',
    state: 'OPEN',
    draft: true,
    ciState: 'NEUTRAL',
    reviewState: null,
    _count: { reviewRequests: 2 },
    ...change,
  },
});

function reader(rows: object[], sees = true, connection: string | null = 'connection') {
  const order: string[] = [];
  const canSeeRepo = vi.fn(() => {
    order.push('access');
    return Promise.resolve(sees);
  });
  const service = new TaskPullRequestsService(
    {
      requireReadableTask: () =>
        Promise.resolve({ user: { id: 'ann' }, task: { id: 'task' }, projectId: 'project' }),
    } as unknown as TasksService,
    {
      listByTask: () => {
        order.push('read');
        return Promise.resolve(rows);
      },
      findConnection: (projectId: string) =>
        Promise.resolve(projectId === 'project' && connection !== null ? { id: connection } : null),
    } as unknown as TaskPullRequestsRepository,
    { canSeeRepo } as unknown as AccessService,
  );
  return { list: () => service.list('acme', 'WEB', 'WEB-1', 'ann'), canSeeRepo, order };
}

describe('TaskPullRequestsService (UL-333)', () => {
  it('asks for the right once, after the read, and answers without the connection', async () => {
    const { list, canSeeRepo, order } = reader([row(2), row(3, { state: 'MERGED' })]);
    const { pullRequests } = await list();
    expect(order).toEqual(['read', 'access']);
    expect(canSeeRepo).toHaveBeenCalledExactlyOnceWith({ id: 'ann' }, 'connection');
    expect(pullRequests).toEqual([
      {
        number: 2,
        title: 'Login',
        url: 'https://github.com/acme/web/pull/2',
        authorLogin: 'octocat',
        state: 'DRAFT',
        ciState: 'NEUTRAL',
        reviewState: null,
        reviewRequested: 2,
        source: 'TITLE',
        drives: true,
        manual: false,
      },
      expect.objectContaining({ number: 3, state: 'MERGED' }),
    ]);
  });

  it('answers the same without the right as without a pull request', async () => {
    const empty = { pullRequests: [] };
    await expect(reader([row(2)], false).list()).resolves.toEqual(empty);
    await expect(reader([]).list()).resolves.toEqual(empty);
    await expect(reader([], false, null).list()).resolves.toEqual(empty);
  });

  it('asks for the right also when nothing is linked, so the time of the answer tells nothing', async () => {
    const { list, canSeeRepo, order } = reader([], false);
    await list();
    expect(order).toEqual(['read', 'access']);
    expect(canSeeRepo).toHaveBeenCalledExactlyOnceWith({ id: 'ann' }, 'connection');
  });

  it('leaves out a pull request of a connection it did not ask about', async () => {
    const { list } = reader([row(2, { projectRepoId: 'former' }), row(3)]);
    expect((await list()).pullRequests.map(({ number }) => number)).toEqual([3]);
  });
});

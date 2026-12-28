// UL-333: who is told that the pull requests of a task changed and what the card is answered. The
// queries, the access table and the sockets are in test/integration/task-pull-requests.int-spec.ts.
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../../core/access/access.service.js';
import type { RealtimePublisher } from '../../../core/realtime/realtime-publisher.js';
import type { UserRateLimits } from '../../../core/rate-limit/user-rate-limits.js';
import { fixtureBody } from '../../../../test/fixtures/github-webhooks/send.js';
import type { TasksService } from '../../tasks/tasks.service.js';
import type { GithubAppService } from '../github-app.service.js';
import type { ManualLinksRepository } from './manual-links.repository.js';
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
    id: `pr-${String(number)}`,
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

function reader(
  rows: object[],
  sees = true,
  connection: string | null = 'connection',
  writes = true,
) {
  const order: string[] = [];
  const canSeeRepo = vi.fn(() => {
    order.push('access');
    return Promise.resolve(sees);
  });
  const service = new TaskPullRequestsService(
    {
      requireReadableTask: () =>
        Promise.resolve({
          user: { id: 'ann' },
          task: { id: 'task' },
          projectId: 'project',
          workspaceId: 'workspace',
        }),
    } as unknown as TasksService,
    {
      listByTask: () => {
        order.push('read');
        return Promise.resolve(rows);
      },
      findConnection: (projectId: string) =>
        Promise.resolve(projectId === 'project' && connection !== null ? { id: connection } : null),
    } as unknown as TaskPullRequestsRepository,
    { canSeeRepo, can: () => Promise.resolve(writes) } as unknown as AccessService,
    {} as ManualLinksRepository,
    {} as GithubAppService,
    {} as UserRateLimits,
    {} as TaskPullRequestsNotifier,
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
        id: 'pr-2',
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

  it('answers the same without the right as without a repository', async () => {
    const empty = { pullRequests: [], canLink: false };
    await expect(reader([row(2)], false).list()).resolves.toEqual(empty);
    await expect(reader([], false, null).list()).resolves.toEqual(empty);
  });

  it('says who may link one: those who see the repository and write the task', async () => {
    await expect(reader([]).list()).resolves.toEqual({ pullRequests: [], canLink: true });
    const { list } = reader([row(2)], true, 'connection', false);
    await expect(list()).resolves.toMatchObject({ pullRequests: [{ number: 2 }], canLink: false });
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

const REPO = 186853002;
const FULL_NAME = 'Codertocat/Hello-World';
const ADDRESS = `https://github.com/${FULL_NAME}/pull/2`;

const restPullRequest = () =>
  (JSON.parse(fixtureBody('pull-request-opened').toString('utf8')) as { pull_request: object })
    .pull_request;

function linker({ writes = true, sees = true, connected = true } = {}) {
  type Link = ManualLinksRepository['link'];
  type Unlink = ManualLinksRepository['unlink'];
  const link = vi.fn<Link>(() => Promise.resolve({ status: 'changed', pullRequestId: 'pr' }));
  const unlink = vi.fn<Unlink>(() => Promise.resolve({ status: 'changed', pullRequestId: 'pr' }));
  const findPullRequest = vi.fn<GithubAppService['findPullRequest']>(() =>
    Promise.resolve({
      repository: { fullName: FULL_NAME, isPrivate: false },
      pullRequest: restPullRequest(),
    }),
  );
  const enforce = vi.fn(() => Promise.resolve());
  const changed = vi.fn(() => Promise.resolve());
  const canSeeRepo = vi.fn(() => Promise.resolve(sees));
  const connection = {
    id: 'connection',
    repoId: BigInt(REPO),
    installationId: 1n,
    fullName: FULL_NAME,
  };
  const service = new TaskPullRequestsService(
    {
      requireReadableTask: () =>
        Promise.resolve({
          user: { id: 'ann' },
          task: { id: 'task' },
          projectId: 'project',
          workspaceId: 'workspace',
        }),
    } as unknown as TasksService,
    {
      findConnection: () => Promise.resolve(connected ? connection : null),
    } as unknown as TaskPullRequestsRepository,
    { canSeeRepo, can: () => Promise.resolve(writes) } as unknown as AccessService,
    { link, unlink } as unknown as ManualLinksRepository,
    { findPullRequest } as unknown as GithubAppService,
    { enforce } as unknown as UserRateLimits,
    { changed } as unknown as TaskPullRequestsNotifier,
  );
  const refusal = (promise: Promise<void>) =>
    promise.then(
      () => 'done',
      (error: unknown) => {
        const { status, response } = error as { status: number; response: { code: string } };
        return [status, response.code];
      },
    );
  return {
    put: (url = ADDRESS) => refusal(service.link(url, 'acme', 'WEB', 'WEB-1', 'ann')),
    remove: () => refusal(service.unlink('pr', 'acme', 'WEB', 'WEB-1', 'ann')),
    link,
    unlink,
    findPullRequest,
    enforce,
    changed,
    canSeeRepo,
  };
}

const SCOPE = {
  workspaceId: 'workspace',
  projectId: 'project',
  userId: 'ann',
  taskId: 'task',
  projectRepoId: 'connection',
};

describe('linking a pull request by hand (UL-334)', () => {
  it('links a known one without asking GitHub, and tells the open cards', async () => {
    const { put, link, findPullRequest, enforce, changed } = linker();
    await expect(put(`${ADDRESS.toLowerCase()}/files`)).resolves.toBe('done');
    expect(link).toHaveBeenCalledExactlyOnceWith(SCOPE, 2, expect.anything(), undefined);
    expect(findPullRequest).not.toHaveBeenCalled();
    expect(enforce).toHaveBeenCalledExactlyOnceWith('github.pr_link', 'ann');
    expect(changed).toHaveBeenCalledExactlyOnceWith(SCOPE, ['pr'], ['task']);
  });

  it('asks GitHub once for an unknown one, in the connected repository only', async () => {
    const { put, link, findPullRequest } = linker();
    link.mockResolvedValueOnce('unknown');
    await expect(put()).resolves.toBe('done');
    expect(findPullRequest).toHaveBeenCalledExactlyOnceWith(1, REPO, 2, expect.any(AbortSignal));
    expect(link).toHaveBeenCalledTimes(2);
    expect(link.mock.calls[1]![3]).toMatchObject({
      githubId: 279147437n,
      snapshot: { state: 'OPEN', headRef: 'changes' },
      body: expect.any(String) as unknown,
      requestedReviewers: [{ githubUserId: 5346n, login: 'octocat' }],
    });
  });

  it('gives up on GitHub after ten seconds', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { put, link } = linker();
    link.mockResolvedValueOnce('unknown');
    await put();
    expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
    timeout.mockRestore();
  });

  it('unlinks the record that was named, in the repository connected now', async () => {
    const { remove, unlink } = linker();
    await expect(remove()).resolves.toBe('done');
    expect(unlink).toHaveBeenCalledExactlyOnceWith(SCOPE, 'pr', expect.anything());
  });

  it('refuses in an order that tells nobody about a repository they do not see', async () => {
    for (const hidden of [{ sees: false }, { connected: false }]) {
      const { put, remove, link, unlink, findPullRequest, enforce } = linker(hidden);
      await expect(put()).resolves.toEqual([409, 'github.not_connected']);
      await expect(put('https://github.com/acme/other/pull/2')).resolves.toEqual([
        409,
        'github.not_connected',
      ]);
      await expect(remove()).resolves.toEqual([409, 'github.not_connected']);
      expect(enforce).toHaveBeenCalledTimes(2);
      await expect(put('https://github.com/acme')).resolves.toEqual([
        400,
        'github.pull_request_url_invalid',
      ]);
      enforce.mockRejectedValueOnce({ status: 429, response: { code: 'rate_limited' } });
      await expect(put()).resolves.toEqual([429, 'rate_limited']);
      for (const spy of [link, unlink, findPullRequest]) expect(spy).not.toHaveBeenCalled();
    }
  });

  it('refuses whoever cannot write the task before anything else', async () => {
    const { put, remove, enforce, canSeeRepo } = linker({ writes: false });
    await expect(put('nothing')).resolves.toEqual([403, 'task.write_forbidden']);
    await expect(remove()).resolves.toEqual([403, 'task.write_forbidden']);
    expect(enforce).not.toHaveBeenCalled();
    expect(canSeeRepo).not.toHaveBeenCalled();
  });

  it('refuses a pull request of another repository without a write or a request', async () => {
    const { put, link, findPullRequest } = linker();
    await expect(put('https://github.com/acme/other/pull/2')).resolves.toEqual([
      400,
      'github.pull_request_other_repo',
    ]);
    expect(link).not.toHaveBeenCalled();
    expect(findPullRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing', null, [404, 'github.pull_request_not_found']],
    ['another shape', { title: 'Login' }, [502, 'github.upstream_failed']],
    ['another number', { ...restPullRequest(), number: 3 }, [502, 'github.upstream_failed']],
    [
      'a pull request of another repository',
      { ...restPullRequest(), base: { ref: 'main', repo: { id: 5 } } },
      [502, 'github.upstream_failed'],
    ],
  ])('stores nothing when GitHub answers with %s', async (_, pullRequest, refusal) => {
    const { put, link, findPullRequest } = linker();
    link.mockResolvedValueOnce('unknown');
    findPullRequest.mockResolvedValueOnce(
      pullRequest && { repository: { fullName: FULL_NAME, isPrivate: false }, pullRequest },
    );
    await expect(put()).resolves.toEqual(refusal);
    expect(link).toHaveBeenCalledOnce();
  });

  it.each([
    ['not_found', [404, 'task.not_found']],
    ['task_not_found', [404, 'task.not_found']],
    ['forbidden', [403, 'task.write_forbidden']],
    ['not_connected', [409, 'github.not_connected']],
    ['repo_changed', [409, 'github.repo_changed']],
  ] as const)(
    'answers the refusal %s of the transaction, and tells nobody',
    async (is, refusal) => {
      const { put, remove, link, unlink, changed } = linker();
      link.mockResolvedValueOnce(is);
      unlink.mockResolvedValueOnce(is);
      await expect(put()).resolves.toEqual(refusal);
      await expect(remove()).resolves.toEqual(refusal);
      expect(changed).not.toHaveBeenCalled();
    },
  );

  it('asks for both rights again inside the transaction, with its client', async () => {
    const { put, link, canSeeRepo } = linker();
    await put();
    canSeeRepo.mockClear();
    const tx = {} as Parameters<Parameters<ManualLinksRepository['link']>[2]['canSeeRepo']>[1];
    await link.mock.calls[0]![2].canSeeRepo('connection', tx);
    expect(canSeeRepo).toHaveBeenCalledExactlyOnceWith({ id: 'ann' }, 'connection', tx);
  });

  it('is quiet when nothing changed, and does not fail with the signal', async () => {
    const { put, remove, link, unlink, changed } = linker();
    link.mockResolvedValueOnce({ status: 'unchanged', pullRequestId: 'pr' });
    unlink.mockResolvedValueOnce({ status: 'unchanged', pullRequestId: null });
    await expect(put()).resolves.toBe('done');
    await expect(remove()).resolves.toBe('done');
    expect(changed).not.toHaveBeenCalled();
    changed.mockRejectedValueOnce(new Error('unreachable'));
    await expect(remove()).resolves.toBe('done');
    expect(changed).toHaveBeenCalledOnce();
  });
});

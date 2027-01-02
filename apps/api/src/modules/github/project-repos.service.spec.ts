// UL-314: which repository a project may be connected to, before the database has its say (the
// locks, the unique rules and the channel are covered by test/integration/project-repos.int-spec.ts).
// Access rules, the connect service and its store are the real ones.
import { HttpException, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessRepository } from '../../core/access/access.repository.js';
import { AccessService } from '../../core/access/access.service.js';
import { ActorContext } from '../../core/access/actor-context.js';
import type { Env } from '../../core/config/env.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import type { RateLimiter } from '../../core/rate-limit/rate-limiter.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { GithubConnectConnection } from './connect/github-connect.connection.js';
import type { GithubConnectRepository } from './connect/github-connect.repository.js';
import { GithubConnectService } from './connect/github-connect.service.js';
import { CHOICE_TTL_MS, GithubConnectStore } from './connect/github-connect.store.js';
import { MemoryRedis } from './connect/github-connect.testing.js';
import type { GithubUserClient } from './connect/github-user.client.js';
import type { GithubAppService, GithubRepository } from './github-app.service.js';
import type { ProjectReposRepository } from './project-repos.repository.js';
import { ProjectReposService } from './project-repos.service.js';

const roles: Record<string, 'ADMIN' | 'MEMBER' | undefined> = {
  alice: 'ADMIN',
  bob: 'ADMIN',
  mia: 'MEMBER',
};
const INPUT = { repoId: '7', notifyChannelId: 'channel' };
const candidate = {
  installationId: '11',
  accountLogin: 'acme',
  repoId: '7',
  fullName: 'acme/old-name',
  isPrivate: false,
};

function setup() {
  const store = new GithubConnectStore(new MemoryRedis());
  const listRepoViewerIds = vi.fn((): Promise<{ id: string }[]> => Promise.resolve([]));
  const access = new AccessService({
    listRepoViewerIds,
    findWorkspaceRole: () => Promise.resolve('MEMBER'),
    findProjectRole: (userId: string) => Promise.resolve(roles[userId] ?? null),
  } as unknown as AccessRepository);
  const github = new GithubConnectService(
    {} as ConfigService<Env, true>,
    access,
    {
      findProject: () => Promise.resolve({ projectId: 'web', workspaceId: 'acme-id' }),
    } as unknown as GithubConnectRepository,
    {
      run: (operation: (one: GithubConnectStore) => unknown) => operation(store),
    } as unknown as GithubConnectConnection,
    { enabled: true } as GithubAppService,
    { isConfigured: () => true } as GithubUserClient,
    {} as RateLimiter,
    {} as ProjectReposRepository,
  );
  const repository = {
    connect: vi.fn<ProjectReposRepository['connect']>(() => Promise.resolve('done')),
    update: vi.fn<ProjectReposRepository['update']>(() => Promise.resolve('done')),
    disconnect: vi.fn<ProjectReposRepository['disconnect']>(() => Promise.resolve('done')),
  };
  const find = vi.fn<GithubAppService['findInstallationRepository']>(() =>
    Promise.resolve<GithubRepository | null>({ fullName: 'acme/web', isPrivate: true }),
  );
  const publishToUsers = vi.fn();
  const service = new ProjectReposService(
    access,
    repository as unknown as ProjectReposRepository,
    github,
    { findInstallationRepository: find } as unknown as GithubAppService,
    { publishToUsers } as unknown as RealtimePublisher,
  );
  return { listRepoViewerIds, publishToUsers, service, store, repository, find };
}

async function refusal(work: Promise<unknown>) {
  const error: unknown = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(HttpException);
  const body = (error as HttpException).getResponse() as { code: string; issues?: unknown };
  return { status: (error as HttpException).getStatus(), ...body };
}

let test: ReturnType<typeof setup>;

beforeEach(async () => {
  vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  test = setup();
  await test.store.saveChoice('web', 'alice', { candidates: [candidate], truncated: false });
});

describe('ProjectReposService (UL-314)', () => {
  it('connects a candidate under the name GitHub gives the installation now', async () => {
    const deadline = vi.spyOn(AbortSignal, 'timeout');
    await test.service.connect('acme', 'WEB', 'alice', INPUT);
    expect(test.find).toHaveBeenCalledExactlyOnceWith(11, 7, expect.any(AbortSignal));
    expect(deadline).toHaveBeenCalledExactlyOnceWith(10_000);
    expect(test.repository.connect).toHaveBeenCalledExactlyOnceWith(
      { projectId: 'web', workspaceId: 'acme-id', userId: 'alice' },
      { installationId: '11', ...INPUT, fullName: 'acme/web', isPrivate: true },
      expect.anything(),
    );
    deadline.mockRestore();
  });

  it('takes nothing that is not in the stored list of this very person', async () => {
    const { service, store, repository, find } = test;
    const absent = { status: 409, code: 'github.repo_not_accessible' };
    const expired = { status: 400, code: 'github.state_invalid' };
    const other = service.connect('acme', 'WEB', 'alice', { ...INPUT, repoId: '8' });
    await expect(refusal(other)).resolves.toMatchObject(absent);
    // Another admin of the project cannot use it, and it does not outlive its 15 minutes.
    await expect(refusal(service.connect('acme', 'WEB', 'bob', INPUT))).resolves.toMatchObject(
      expired,
    );
    // A newer attempt of the same person replaces the list.
    await store.saveChoice('web', 'alice', { candidates: [], truncated: false });
    await expect(refusal(service.connect('acme', 'WEB', 'alice', INPUT))).resolves.toMatchObject(
      absent,
    );
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + CHOICE_TTL_MS });
    await expect(refusal(service.connect('acme', 'WEB', 'alice', INPUT))).resolves.toMatchObject(
      expired,
    );
    vi.useRealTimers();
    expect(find).not.toHaveBeenCalled();
    expect(repository.connect).not.toHaveBeenCalled();
  });

  it('refuses a candidate the installation no longer has', async () => {
    test.find.mockResolvedValueOnce(null);
    const attempt = test.service.connect('acme', 'WEB', 'alice', INPUT);
    await expect(refusal(attempt)).resolves.toMatchObject({
      status: 409,
      code: 'github.repo_not_accessible',
    });
    expect(test.repository.connect).not.toHaveBeenCalled();
  });

  it.each([
    ['mia', { status: 403, code: 'github.manage_forbidden' }],
    ['zoe', { status: 404, code: 'project.not_found' }],
  ])('refuses every write of %s', async (userId, answer) => {
    const { service, repository } = test;
    for (const work of [
      service.connect('acme', 'WEB', userId, INPUT),
      service.update('acme', 'WEB', userId, { notifyChannelId: 'channel' }),
      service.update('acme', 'WEB', userId, { visibility: 'PROJECT', repoId: '7' }),
      service.update('acme', 'WEB', userId, { rules: { prMergedToDone: false }, repoId: '7' }),
      service.disconnect('acme', 'WEB', userId),
    ]) {
      await expect(refusal(work)).resolves.toMatchObject(answer);
    }
    for (const write of Object.values(repository)) expect(write).not.toHaveBeenCalled();
  });

  it('refuses every write of a support session acting as the admin', async () => {
    const { service, repository } = test;
    const impersonation = { id: 'imp', adminUserId: 'support', parentSessionId: 'parent' };
    const writes = [
      () => service.connect('acme', 'WEB', 'alice', INPUT),
      () => service.update('acme', 'WEB', 'alice', { notifyChannelId: 'channel' }),
      () => service.update('acme', 'WEB', 'alice', { visibility: 'PROJECT', repoId: '7' }),
      () =>
        service.update('acme', 'WEB', 'alice', { rules: { prMergedToDone: false }, repoId: '7' }),
      () => service.disconnect('acme', 'WEB', 'alice'),
    ];
    for (const write of writes) {
      const answer = await ActorContext.run(() => refusal(write()), impersonation);
      expect(answer.status).toBe(403);
    }
    for (const write of Object.values(repository)) expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ['not_found', 404, 'project.not_found'],
    ['forbidden', 403, 'github.manage_forbidden'],
    ['project_connected', 409, 'github.project_already_connected'],
    ['repo_connected', 409, 'github.repo_already_connected'],
    ['installation_gone', 409, 'github.repo_not_accessible'],
  ] as const)('turns the refusal %s of the transaction into %d', async (outcome, status, code) => {
    test.repository.connect.mockResolvedValueOnce(outcome);
    const answer = await refusal(test.service.connect('acme', 'WEB', 'alice', INPUT));
    expect(answer).toMatchObject({ status, code });
  });

  it('says on a channel change what is wrong: nothing connected, another repository, or the field', async () => {
    const change = () =>
      refusal(test.service.update('acme', 'WEB', 'alice', { notifyChannelId: 'x' }));
    test.repository.update.mockResolvedValueOnce('not_connected');
    await expect(change()).resolves.toMatchObject({ status: 404, code: 'github.not_connected' });
    test.repository.update.mockResolvedValueOnce('repo_changed');
    await expect(change()).resolves.toMatchObject({ status: 409, code: 'github.repo_changed' });
    test.repository.update.mockResolvedValueOnce('channel_invalid');
    await expect(change()).resolves.toMatchObject({
      status: 400,
      code: 'validation.failed',
      issues: [{ path: 'notifyChannelId', code: 'github.notify_channel_invalid' }],
    });
  });

  it('connects with the visibility the admin chose, in the same write (UL-315)', async () => {
    await test.service.connect('acme', 'WEB', 'alice', { ...INPUT, visibility: 'CHANNEL' });
    expect(test.repository.connect).toHaveBeenCalledOnce();
    expect(test.repository.connect.mock.calls[0]![1]).toMatchObject({ visibility: 'CHANNEL' });
    expect(test.repository.update).not.toHaveBeenCalled();
  });

  it('passes on who sees the repository, alone or with the channel (UL-315)', async () => {
    const scope = { projectId: 'web', workspaceId: 'acme-id', userId: 'alice' };
    for (const changes of [
      { visibility: 'CHANNEL' as const, repoId: '7' },
      { visibility: 'PROJECT' as const, repoId: '7', notifyChannelId: 'channel' },
    ]) {
      await test.service.update('acme', 'WEB', 'alice', changes);
      expect(test.repository.update).toHaveBeenLastCalledWith(scope, changes, expect.anything());
    }
  });

  it('hands the transaction the rules of AccessService', async () => {
    await test.service.connect('acme', 'WEB', 'alice', INPUT);
    const { canManage, canReadChannel } = test.repository.connect.mock.calls[0]![2];
    expect(canManage('MEMBER', 'MEMBER')).toBe(false);
    expect(canManage('MEMBER', 'ADMIN')).toBe(true);
    const channel = { id: 'c', type: 'PRIVATE' as const, workspaceId: 'acme-id', projectId: 'web' };
    const facts = { channel, workspaceRole: 'ADMIN' as const, projectRole: 'ADMIN' as const };
    expect(canReadChannel({ ...facts, channelRole: null })).toBe(false);
    expect(canReadChannel({ ...facts, channelRole: 'MEMBER' })).toBe(true);
  });
});

describe('ProjectReposService and the open tasks (UL-333)', () => {
  const TX = {} as Prisma.TransactionClient;
  const EVENT = 'task:pull-requests:changed';
  const ALL = { workspaceSlug: 'acme', projectKey: 'WEB', taskKeys: null };
  const people = (...ids: string[]) => Promise.resolve(ids.map((id) => ({ id })));

  it('sends one signal to each who saw the repository before a change or sees it now', async () => {
    const { service, repository, listRepoViewerIds, publishToUsers } = test;
    repository.update.mockImplementationOnce(async (_scope, _changes, { beforeAccessChange }) => {
      listRepoViewerIds.mockReturnValueOnce(people('ann', 'ben'));
      await beforeAccessChange('connection', TX);
      expect(listRepoViewerIds).toHaveBeenLastCalledWith('connection', TX);
      // Not before the commit.
      expect(publishToUsers).not.toHaveBeenCalled();
      listRepoViewerIds.mockReturnValueOnce(people('ben', 'cat'));
      return 'done';
    });
    await service.update('acme', 'WEB', 'alice', { notifyChannelId: 'channel' });
    expect(publishToUsers).toHaveBeenCalledExactlyOnceWith(['ann', 'ben', 'cat'], EVENT, ALL);
  });

  it('sends it to those who saw the repository before a disconnect', async () => {
    const { service, repository, listRepoViewerIds, publishToUsers } = test;
    repository.disconnect.mockImplementationOnce(async (_scope, _canManage, note) => {
      listRepoViewerIds.mockReturnValueOnce(people('ann'));
      await note('connection', TX);
      return 'done';
    });
    await service.disconnect('acme', 'WEB', 'alice');
    expect(publishToUsers).toHaveBeenCalledExactlyOnceWith(['ann'], EVENT, ALL);
  });

  it('sends nothing when nobody loses or gets the repository, or the change is refused', async () => {
    const { service, repository, publishToUsers } = test;
    await service.update('acme', 'WEB', 'alice', { rules: { prMergedToDone: false }, repoId: '7' });
    await service.disconnect('acme', 'WEB', 'alice');
    repository.update.mockImplementationOnce(async (_scope, _changes, { beforeAccessChange }) => {
      await beforeAccessChange('connection', TX);
      return 'not_connected';
    });
    await refusal(service.update('acme', 'WEB', 'alice', { notifyChannelId: 'channel' }));
    expect(publishToUsers).not.toHaveBeenCalled();
  });

  it('still tells those from before, and answers, when the second list cannot be read', async () => {
    const { service, repository, listRepoViewerIds, publishToUsers } = test;
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    repository.update.mockImplementationOnce(async (_scope, _changes, { beforeAccessChange }) => {
      listRepoViewerIds.mockReturnValueOnce(people('ann'));
      await beforeAccessChange('connection', TX);
      listRepoViewerIds.mockRejectedValueOnce(new Error('down'));
      return 'done';
    });
    await expect(
      service.update('acme', 'WEB', 'alice', { notifyChannelId: 'channel' }),
    ).resolves.toBeUndefined();
    expect(publishToUsers).toHaveBeenCalledExactlyOnceWith(['ann'], EVENT, ALL);
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });
});

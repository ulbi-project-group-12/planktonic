// The App is installed again, removed, suspended, or loses a repository, on real Postgres and Redis
// (UL-1024): what becomes of the connection, what people see after it, and the events that come late
// or twice. The worker's processor is called directly, so each test decides the order.
import { randomUUID } from 'node:crypto';
import {
  GithubConnectionResponseSchema,
  ListTaskEventsResponseSchema,
  ListTaskPullRequestsResponseSchema,
} from '@app/contracts';
import { type Job, DelayedError } from 'bullmq';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditRepository } from '../../src/core/audit/audit.repository.js';
import { AuditService } from '../../src/core/audit/audit.service.js';
import { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { GithubDeliveryRepository } from '../../src/modules/github/github-delivery.repository.js';
import type { GithubWebhookJob } from '../../src/modules/github/github-delivery.service.js';
import type { GithubEventRouter } from '../../src/modules/github/github-event-router.js';
import { GithubWebhookProcessor } from '../../src/modules/github/github-webhook.processor.js';
import {
  InstallationEventsRepository,
  type ListViewers,
} from '../../src/modules/github/installation-events.repository.js';
import { ProjectReposRepository } from '../../src/modules/github/project-repos.repository.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { deliveryIdOf } from '../fixtures/github-webhooks/delivery-id.js';
import { titled, useGithubBoard } from './support/github-board.js';
import {
  type Change,
  connectRepository,
  useGithubDeliveries,
} from './support/github-deliveries.js';
import { authorization } from './support/http.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';
import { waitingOn } from './support/locks.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, WAIT, waitFor } from './support/wait.js';

// The settings answer `unavailable` on a stack without an App.
await vi.hoisted(async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  Object.assign(process.env, {
    GITHUB_APP_ID: '424242',
    GITHUB_APP_WEBHOOK_SECRET: 'int-webhook-secret-1024-0123456789abcdef',
    GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    }).privateKey,
    GITHUB_APP_CLIENT_ID: 'Iv23unit1024',
    GITHUB_APP_CLIENT_SECRET: 'unit-client-secret-1024',
  });
});

const stand = useStand({ instances: ['test-api-1'], rateLimits: NO_RATE_LIMITS });
const github = useGithubDeliveries(stand);
const { deliver, insert, run, signalled } = github;
const board = useGithubBoard(stand, github);

/** The installation of the fixtures, and the one after the App was installed again. */
const [OLD, NEW] = [1, 3];
const ACCOUNT = 1001;
const REPO = 186853002;
const MINUTE = 60_000;

type Person = 'admin' | 'reader' | 'member';
let ids: Record<Person, string>;
let channelId: string;

beforeEach(async () => {
  const { prisma } = stand;
  const projectId = board.project().id;
  const { workspaceId } = await prisma.project.findUniqueOrThrow({ where: { id: projectId } });
  const person = async (name: Person) => {
    const { id } = await prisma.user.create({
      data: {
        name,
        email: `${name}-${randomUUID()}@example.test`,
        passwordHash: '!',
        emailVerifiedAt: new Date(),
        workspaceMemberships: { create: { workspaceId, role: 'MEMBER' } },
        projectMemberships: {
          create: { projectId, role: name === 'admin' ? 'ADMIN' : 'MEMBER' },
        },
      },
    });
    return id;
  };
  ids = {
    admin: await person('admin'),
    reader: await person('reader'),
    member: await person('member'),
  };
  // Only the admin, who is the stand-in author, and the reader see the repository.
  const channel = await prisma.channel.create({
    data: {
      workspaceId,
      projectId,
      type: 'PRIVATE',
      name: 'pull-requests',
      createdById: ids.admin,
      members: {
        create: [ids.admin, ids.reader].map((userId) => ({ userId, role: 'MEMBER' as const })),
      },
    },
  });
  channelId = channel.id;
  await prisma.projectRepo.updateMany({
    data: { visibility: 'CHANNEL', notifyChannelId: channelId, connectedById: ids.admin },
  });
});

async function request(who: Person, path: string, method = 'GET'): Promise<unknown> {
  const app = stand.apps[0]!;
  const response = await fetch(
    `${await app.getUrl()}/api/workspaces/${board.project().slug}/projects/WEB${path}`,
    { method, headers: { authorization: await authorization(app, ids[who]) } },
  );
  expect(response.ok).toBe(true);
  return method === 'GET' ? response.json() : null;
}

const settings = async (who: Person = 'admin') =>
  GithubConnectionResponseSchema.parse(await request(who, '/github')).status;

/** All that shows the pull request to one person, and the badge of its channel. */
async function seenBy(who: Person) {
  const card = await request(who, '/tasks/WEB-1/pull-requests');
  const history = await request(who, '/tasks/WEB-1/events');
  const channels = (await request(who, '/channels')) as { id: string; unreadCount: number }[];
  return {
    settings: await settings(who),
    card: ListTaskPullRequestsResponseSchema.parse(card).pullRequests.map(({ number }) => number),
    history: ListTaskEventsResponseSchema.parse(history).events.map(
      ({ actorType, pullRequest }) => [actorType, pullRequest?.number ?? null],
    ),
    unread: channels.find(({ id }) => id === channelId)?.unreadCount,
  };
}

const open = (change: Change = {}) => deliver('opened', { ...titled('WEB-1 Login'), ...change });

/** A minute after everything stored so far, as GitHub's own time of the new installation. */
const later = () => new Date(Date.now() + MINUTE);

function created(repoIds: number[], { id = NEW, at = later(), accountId = ACCOUNT } = {}) {
  return insert(
    'installation',
    'created',
    {
      installation: {
        id,
        created_at: at.toISOString(),
        account: { id: accountId, login: 'acme-1', type: 'Organization' },
      },
      repositories: repoIds.map((repoId) => ({ id: repoId })),
    },
    id,
  );
}
const installation = (action: string, id = OLD, receivedAt?: Date) =>
  insert('installation', action, { installation: { id } }, id, receivedAt);
const repositories = (action: 'added' | 'removed', id = OLD, receivedAt?: Date) =>
  insert(
    'installation_repositories',
    action,
    {
      repositories_added: action === 'added' ? [{ id: REPO }] : [],
      repositories_removed: action === 'removed' ? [{ id: REPO }] : [],
    },
    id,
    receivedAt,
  );

const connection = () =>
  stand.prisma.projectRepo.findFirst({ select: { id: true, installationId: true } });
const records = () =>
  stand.prisma.auditLog.findMany({
    where: { action: 'github.repo_disconnected' },
    select: { actorKind: true, actorUserId: true, targetId: true, before: true, reason: true },
  });

describe('a lost connection ends as one that a person disconnects (UL-1024)', () => {
  const GONE = { settings: 'disconnected', card: [], history: [['GITHUB', null]] };

  it.each([
    ['a person disconnects it', null, () => request('admin', '/github/repository', 'DELETE')],
    ['the App is removed', 'installation_deleted', async () => run(await installation('deleted'))],
    [
      'the installation loses the repository',
      'repository_removed',
      async () => run(await repositories('removed')),
    ],
    [
      'it is installed again without it',
      'reinstalled_without_repository',
      async () => run(await created([5])),
    ],
  ])(
    '%s',
    async (_label, reason, end) => {
      await open();
      const shown = { settings: 'connected', card: [2], history: [['GITHUB', 2]], unread: 1 };
      for (const who of ['admin', 'reader'] as const) expect(await seenBy(who)).toEqual(shown);
      expect(await seenBy('member')).toMatchObject(GONE);

      await end();

      // The message stays, as it is part of the channel, and so does the badge.
      for (const who of ['admin', 'reader'] as const) {
        expect(await seenBy(who)).toEqual({ ...GONE, unread: 1 });
      }
      expect(await seenBy('member')).toMatchObject(GONE);
      await expect(stand.prisma.pullRequest.count()).resolves.toBe(0);
      await expect(records()).resolves.toEqual([
        {
          actorKind: reason ? 'SYSTEM' : 'USER',
          actorUserId: reason ? null : ids.admin,
          targetId: board.project().id,
          before: { repoId: String(REPO), installationId: String(OLD) },
          reason,
        },
      ]);
      // The disconnect of the api has its own publisher (task-pull-requests.int-spec.ts).
      if (reason) {
        const [signal, ...rest] = signalled().filter(
          ({ payload }) => (payload as { taskKeys: unknown }).taskKeys === null,
        );
        expect(rest).toEqual([]);
        expect(signal).toMatchObject({
          event: 'task:pull-requests:changed',
          payload: { workspaceSlug: board.project().slug, projectKey: 'WEB' },
        });
        expect([...signal!.userIds].sort()).toEqual([ids.admin, ids.reader].sort());
      }
      // An event of that installation is not ours any more.
      await expect(open({ at: 2 })).resolves.toBe('IGNORED');
    },
    caseTimeout(2),
  );
});

describe('the App is installed again (UL-1024)', () => {
  it('goes on with the same connection: its pull requests, its settings and new events', async () => {
    await open();
    const before = await connection();
    await expect(run(await created([5, REPO]))).resolves.toBe('DONE');

    await expect(connection()).resolves.toEqual({ ...before, installationId: BigInt(NEW) });
    expect(await settings()).toBe('connected');
    await expect(
      deliver('edited', { at: 2, installationId: NEW, ...titled('WEB-1 Renamed') }),
    ).resolves.toBe('DONE');
    await expect(stand.prisma.pullRequest.findMany()).resolves.toMatchObject([
      { title: 'WEB-1 Renamed' },
    ]);
    // Nothing of the old installation is left; that of another account is.
    const left = await stand.prisma.githubInstallation.findMany({ orderBy: { id: 'asc' } });
    expect(left.map(({ id }) => id)).toEqual([2n, BigInt(NEW)]);
    await expect(records()).resolves.toEqual([]);
  });

  it('a late or repeated event about the old installation changes nothing', async () => {
    const again = await created([REPO]);
    await run(again);
    const before = await connection();
    await expect(run(await installation('deleted'))).resolves.toBe('DONE');
    await expect(run(await repositories('removed'))).resolves.toBe('DONE');
    await expect(run(again)).resolves.toBe('SKIPPED');
    await expect(connection()).resolves.toEqual(before);
    await expect(records()).resolves.toEqual([]);
  });

  it('an old installation does not take the connection of a newer one', async () => {
    const at = new Date(Date.now() - MINUTE);
    await run(await created([REPO], { at }));
    await expect(connection()).resolves.toMatchObject({ installationId: BigInt(OLD) });
  });

  it('a removed one does not take it either, and it does not stay with the old one', async () => {
    const first = await created([REPO]);
    await run(await installation('deleted', NEW));
    await run(first);
    await expect(connection()).resolves.toBeNull();
    await expect(records()).resolves.toMatchObject([{ reason: 'reinstalled_without_repository' }]);
  });

  it('two events at once end in one of the two orders', async () => {
    const both = [await created([REPO]), await installation('deleted')];
    await expect(Promise.all(both.map((id) => run(id)))).resolves.toEqual(['DONE', 'DONE']);
    const now = await connection();
    if (now) expect(now.installationId).toBe(BigInt(NEW));
    await expect(records()).resolves.toHaveLength(now ? 0 : 1);
    await expect(stand.prisma.githubInstallation.count({ where: { id: OLD } })).resolves.toBe(0);
  });

  it('a pull request waits until the new installation is known', async () => {
    const first = await created([REPO]);
    const early = await github.store('opened', { ...titled('WEB-1'), installationId: NEW });
    const prisma = stand.apps[0]!.get(PrismaService);
    const waiting = new GithubWebhookProcessor(
      new GithubDeliveryRepository(prisma),
      {} as GithubEventRouter,
      {} as InstallationEventsRepository,
    ).process({
      data: { deliveryId: early, event: 'pull_request' },
      moveToDelayed: () => Promise.resolve(),
    } as unknown as Job<GithubWebhookJob>);
    await expect(waiting).rejects.toBeInstanceOf(DelayedError);
    await run(first);
    await expect(run(early)).resolves.toBe('DONE');
    await expect(stand.prisma.pullRequest.count()).resolves.toBe(1);
  });
});

describe('an old removal (UL-1024)', () => {
  it('does not end a connection made after it', async () => {
    const removal = await repositories('removed', OLD, new Date(Date.now() - MINUTE));
    await stand.prisma.projectRepo.deleteMany();
    await connectRepository(stand.prisma, board.project().id);
    await run(removal);
    await expect(connection()).resolves.not.toBeNull();
    await expect(records()).resolves.toEqual([]);
  });

  it('does not end one whose repository was given back, also when that comes first', async () => {
    const removal = await repositories('removed', OLD, new Date(Date.now() - MINUTE));
    await run(await repositories('added'));
    await run(removal);
    await expect(connection()).resolves.not.toBeNull();
  });
});

/** The pid of a backend that waits for `pid`, once there is one. */
const waiterOf = (pid: number) =>
  waitFor(async () => {
    const waiting = await waitingOn(stand.prisma, pid);
    if (waiting === null) throw new Error('Nobody waits for the first transaction yet');
    return waiting;
  });

async function pidOf(tx: Prisma.TransactionClient): Promise<number> {
  const [row] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  return row!.pid;
}

/**
 * Runs `first` up to where it calls `hold`, in its transaction; then `second` until it waits for
 * that transaction; then lets both go on.
 */
async function whileHeld(
  first: (hold: (tx: Prisma.TransactionClient) => Promise<void>) => Promise<unknown>,
  second: () => Promise<unknown>,
): Promise<unknown[]> {
  const reached = Promise.withResolvers<number>();
  const released = Promise.withResolvers<undefined>();
  const running = [
    first(async (tx) => {
      reached.resolve(await pidOf(tx));
      await released.promise;
    }),
  ];
  running[0]!.then(() => {
    reached.reject(new Error('The first ended without a hold'));
  }, reached.reject);
  try {
    const pid = await reached.promise;
    running.push(second());
    await waiterOf(pid);
  } finally {
    released.resolve(undefined);
    await Promise.allSettled(running);
  }
  return Promise.all(running);
}

/** The writes of the api, as its service calls them. */
const connections = () => stand.apps[0]!.get(ProjectReposRepository, { strict: false });
const allowed = { canManage: () => true, canReadChannel: () => true };
async function scope() {
  const projectId = board.project().id;
  const { workspaceId } = await stand.prisma.project.findUniqueOrThrow({
    where: { id: projectId },
  });
  return { projectId, workspaceId, userId: ids.admin };
}

/** After the connection made in the same test. */
const ending = {
  deleted: { reason: 'installation_deleted', store: () => installation('deleted', OLD, later()) },
  removed: { reason: 'repository_removed', store: () => repositories('removed', OLD, later()) },
};

describe.each(['deleted', 'removed'] as const)('a person at the same time as `%s`', (action) => {
  const { reason, store } = ending[action];

  it(
    'who connects is seen by it: it waits, and ends the new connection',
    async () => {
      await stand.prisma.projectRepo.deleteMany();
      const other = await stand.prisma.project.findFirstOrThrow({ where: { key: 'APP' } });
      const event = await store();
      const who = await scope();
      const running: Promise<unknown>[] = [];
      const undo = new Error('undo');
      try {
        // An uncommitted connection of the same repository stops the connect at its insert, after all
        // its locks. It goes through the other installation, so nothing else waits for it.
        await expect(
          stand.prisma.$transaction(
            async (tx) => {
              await tx.projectRepo.create({
                data: {
                  projectId: other.id,
                  installationId: 2,
                  repoId: REPO,
                  fullName: 'acme/web',
                  isPrivate: false,
                },
              });
              const repo = {
                installationId: String(OLD),
                repoId: String(REPO),
                fullName: 'acme/web',
                isPrivate: false,
                notifyChannelId: channelId,
              };
              running.push(connections().connect(who, repo, allowed));
              const connecting = await waiterOf(await pidOf(tx));
              running.push(run(event));
              await waiterOf(connecting);
              throw undo;
            },
            { timeout: LOCK_HOLD_TIMEOUT_MS + WAIT.timeout },
          ),
        ).rejects.toBe(undo);
      } finally {
        await Promise.allSettled(running);
      }
      await expect(Promise.all(running)).resolves.toEqual(['done', 'DONE']);
      await expect(connection()).resolves.toBeNull();
      await expect(records()).resolves.toMatchObject([{ actorKind: 'SYSTEM', reason }]);
    },
    caseTimeout(2),
  );

  it('who disconnects first is the only one in the audit log', async () => {
    const event = await store();
    const who = await scope();
    const results = await whileHeld(
      (hold) => connections().disconnect(who, allowed.canManage, (_id, tx) => hold(tx)),
      () => run(event),
    );
    expect(results).toEqual(['done', 'DONE']);
    await expect(connection()).resolves.toBeNull();
    await expect(records()).resolves.toMatchObject([{ actorUserId: ids.admin, reason: null }]);
    expect(signalled()).toEqual([]);
  });

  it('who disconnects second finds nothing to disconnect', async () => {
    await store();
    const who = await scope();
    const events = new InstallationEventsRepository(
      stand.apps[0]!.get(PrismaService),
      new AuditService(new AuditRepository()),
    );
    const noted: string[] = [];
    const [, result] = await whileHeld(
      (hold) => {
        const viewers: ListViewers = async (_id, tx) => {
          await hold(tx);
          return [];
        };
        return action === 'deleted'
          ? events.applyDeleted(BigInt(OLD), viewers)
          : events.applyRemoved(BigInt(OLD), viewers);
      },
      () =>
        connections().disconnect(who, allowed.canManage, (id) => {
          noted.push(id);
          return Promise.resolve();
        }),
    );
    expect(result).toBe('done');
    expect(noted).toEqual([]);
    await expect(records()).resolves.toMatchObject([{ actorKind: 'SYSTEM', reason }]);
  });
});

describe('the App is suspended (UL-1024)', () => {
  const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE);
  const suspendedAt = async () =>
    (await stand.prisma.githubInstallation.findUniqueOrThrow({ where: { id: OLD } })).suspendedAt;

  beforeEach(async () => {
    await stand.prisma.githubInstallation.updateMany({ data: { createdAt: ago(60) } });
  });

  it('keeps the connection, and an old suspension does not come back', async () => {
    await run(await installation('suspend'));
    await expect(suspendedAt()).resolves.toBeInstanceOf(Date);
    await expect(connection()).resolves.not.toBeNull();
    await run(await installation('unsuspend'));
    await expect(suspendedAt()).resolves.toBeNull();
    // Sent again under another id.
    await run(await installation('suspend', OLD, ago(1)));
    await expect(suspendedAt()).resolves.toBeNull();
  });

  it('goes on with the first event after it when the one that resumed it is lost', async () => {
    await run(await installation('suspend', OLD, ago(10)));
    await expect(suspendedAt()).resolves.toEqual(expect.any(Date));

    await expect(open({ deliveryId: deliveryIdOf(ago(5)) })).resolves.toBe('DONE');
    await expect(suspendedAt()).resolves.toBeNull();
    await expect(stand.prisma.pullRequest.count()).resolves.toBe(1);
  });

  it.each([
    ['from before it, which came late', () => deliveryIdOf(ago(15))],
    ['of an unknown time', () => randomUUID()],
  ])('is not ended by an event %s', async (_label, deliveryId) => {
    await run(await installation('suspend', OLD, ago(10)));
    const before = await suspendedAt();
    expect(before).toEqual(expect.any(Date));

    await expect(open({ deliveryId: deliveryId() })).resolves.toBe('DONE');
    await expect(suspendedAt()).resolves.toEqual(before);
    await expect(stand.prisma.pullRequest.count()).resolves.toBe(1);
  });
});

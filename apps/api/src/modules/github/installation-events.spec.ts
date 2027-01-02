// UL-1024: what the events of an installation do to the connections, over in-memory tables. Real SQL,
// its locks and what people see afterwards are in test/integration/github-reinstall.int-spec.ts.
import { Logger } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryIdOf } from '../../../test/fixtures/github-webhooks/delivery-id.js';
import type { AccessService } from '../../core/access/access.service.js';
import type { AuditService } from '../../core/audit/audit.service.js';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  InstallationHandler,
  InstallationRepositoriesHandler,
  LostConnections,
} from './installation-events.handler.js';
import { InstallationEventsRepository } from './installation-events.repository.js';

const [OLD, NEW] = [1n, 2n];
const ACCOUNT = 9n;
const REPO = 7n;
const at = (minute: number) => new Date(Date.UTC(2027, 0, 2, 12, minute));

interface Installation {
  id: bigint;
  accountId: bigint;
  createdAt: Date;
  suspendedAt: Date | null;
}
interface Delivery {
  deliveryId: string;
  installationId: bigint;
  event: string;
  action: string;
  receivedAt: Date;
  payload: Record<string, unknown>;
}

let installations: Installation[];
let repos: {
  id: string;
  projectId: string;
  repoId: bigint;
  installationId: bigint;
  createdAt: Date;
  githubUpdatedAt: Date;
}[];
let deliveries: Delivery[];
let steps: string[];
const record = vi.fn<AuditService['record']>();
const publishToUsers = vi.fn<RealtimePublisher['publishToUsers']>();
const suspendWhere = vi.fn();

/** The statements the repository sends, each told by its table. */
const tx = {
  $executeRaw: (sql: TemplateStringsArray) => {
    steps.push(sql.join('').includes('pg_advisory_xact_lock') ? 'lock' : 'other');
    return Promise.resolve(1);
  },
  $queryRaw: (sql: TemplateStringsArray, arg: bigint | { values: bigint[] }) => {
    const text = sql.join('');
    if (text.includes('FROM github_deliveries')) {
      return Promise.resolve(
        deliveries
          .filter(({ installationId }) => installationId === arg)
          .map(({ payload, ...row }) => ({
            ...row,
            added: payload.repositories_added ?? null,
            removed: payload.repositories_removed ?? null,
          })),
      );
    }
    expect(text).toContain('FOR UPDATE');
    const ids = (arg as { values: bigint[] }).values;
    if (text.includes('FROM github_installations')) {
      steps.push('lock installations');
      return Promise.resolve([]);
    }
    steps.push('lock connections');
    return Promise.resolve(repos.filter(({ installationId }) => ids.includes(installationId)));
  },
  githubInstallation: {
    findMany: ({
      where,
    }: {
      where: { accountId: bigint; id: { not: bigint }; createdAt: { lt: Date } };
    }) =>
      Promise.resolve(
        installations.filter(
          (one) =>
            one.accountId === where.accountId &&
            one.id !== where.id.not &&
            one.createdAt < where.createdAt.lt,
        ),
      ),
    createMany: ({ data }: { data: Installation[] }) => {
      for (const row of data) {
        if (!installations.some(({ id }) => id === row.id)) installations.push(row);
      }
      return Promise.resolve({ count: 1 });
    },
    deleteMany: ({ where }: { where: { id: bigint | { in: bigint[] } } }) => {
      const ids = typeof where.id === 'bigint' ? [where.id] : where.id.in;
      // The foreign key: RESTRICT.
      expect(repos.some(({ installationId }) => ids.includes(installationId))).toBe(false);
      installations = installations.filter(({ id }) => !ids.includes(id));
      return Promise.resolve({ count: 1 });
    },
    updateMany: suspendWhere,
  },
  projectRepo: {
    update: ({ where, data }: { where: { id: string }; data: { installationId: bigint } }) => {
      expect(installations.some(({ id }) => id === data.installationId)).toBe(true);
      Object.assign(
        repos.find(({ id }) => id === where.id)!,
        data,
      );
      return Promise.resolve({});
    },
    deleteMany: ({ where }: { where: { id: string } }) => {
      steps.push('delete');
      repos = repos.filter(({ id }) => id !== where.id);
      return Promise.resolve({ count: 1 });
    },
  },
  project: {
    findUniqueOrThrow: () => Promise.resolve({ key: 'WEB', workspace: { slug: 'acme' } }),
  },
};

let installation: InstallationHandler;
let repository: InstallationEventsRepository;
let repositories: InstallationRepositoriesHandler;

beforeEach(() => {
  vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  steps = [];
  installations = [{ id: OLD, accountId: ACCOUNT, createdAt: at(0), suspendedAt: null }];
  repos = [
    {
      id: 'connection',
      projectId: 'project',
      repoId: REPO,
      installationId: OLD,
      createdAt: at(1),
      githubUpdatedAt: at(1),
    },
  ];
  deliveries = [];
  publishToUsers.mockReset();
  suspendWhere.mockReset().mockResolvedValue({ count: 1 });
  record.mockReset().mockImplementation(() => {
    steps.push('record');
    return Promise.resolve({ id: 'record' });
  });
  const access = {
    listRepoViewerIds: () => {
      steps.push('viewers');
      return Promise.resolve(['ann', 'ben']);
    },
  } as unknown as AccessService;
  repository = new InstallationEventsRepository(
    {
      githubInstallation: {
        findUnique: () => Promise.resolve(installations[0] ?? null),
      },
      githubDelivery: { findUniqueOrThrow: () => Promise.resolve({ receivedAt: at(30) }) },
      $transaction: async (work: (client: Prisma.TransactionClient) => Promise<unknown>) => {
        const result = await work(tx as unknown as Prisma.TransactionClient);
        // Nothing is sent before the commit.
        expect(publishToUsers).not.toHaveBeenCalled();
        return result;
      },
    } as unknown as PrismaService,
    { record } as unknown as AuditService,
  );
  const connections = new LostConnections(access, {
    publishToUsers,
  } as unknown as RealtimePublisher);
  installation = new InstallationHandler(repository, connections);
  repositories = new InstallationRepositoriesHandler(repository, connections);
});

/** Stores a delivery received at `minute`; `run` handles it. */
function store(
  event: string,
  action: string,
  installationId: bigint,
  minute: number,
  payload: Record<string, unknown> = {},
): Delivery {
  const deliveryId = `delivery-${String(deliveries.length)}`;
  const row = { deliveryId, installationId, event, action, receivedAt: at(minute), payload };
  deliveries.push(row);
  return row;
}
function run(row: Delivery): Promise<void> {
  publishToUsers.mockClear();
  const handler = row.event === 'installation' ? installation : repositories;
  return handler.handle({ ...row, status: 'PENDING' });
}
const created = (id: bigint, minute: number, ...repoIds: bigint[]) =>
  store('installation', 'created', id, minute, {
    installation: {
      created_at: at(minute).toISOString(),
      account: { id: Number(ACCOUNT), login: 'acme', type: 'Organization' },
    },
    repositories: repoIds.map((one) => ({ id: Number(one) })),
  });
const list = (action: 'added' | 'removed', id: bigint, minute: number, repoId = REPO) =>
  store('installation_repositories', action, id, minute, {
    repositories_added: action === 'added' ? [{ id: Number(repoId) }] : [],
    repositories_removed: action === 'removed' ? [{ id: Number(repoId) }] : [],
  });

const expectLost = (reason: string) => {
  expect(repos).toEqual([]);
  expect(steps.slice(-3)).toEqual(['viewers', 'delete', 'record']);
  expect(record).toHaveBeenCalledExactlyOnceWith(tx, {
    actor: { kind: 'system', name: 'github.webhook' },
    action: 'github.repo_disconnected',
    target: { type: 'project', id: 'project' },
    before: { repoId: REPO, installationId: OLD },
    reason,
  });
  expect(publishToUsers).toHaveBeenCalledExactlyOnceWith(
    ['ann', 'ben'],
    'task:pull-requests:changed',
    { workspaceSlug: 'acme', projectKey: 'WEB', taskKeys: null },
  );
};
const expectKept = (installationId: bigint) => {
  expect(repos).toMatchObject([{ id: 'connection', installationId }]);
  expect(record).not.toHaveBeenCalled();
  expect(publishToUsers).not.toHaveBeenCalled();
};

describe('the App is removed (UL-1024)', () => {
  it('ends the connection as a person does, and forgets the installation', async () => {
    const deleted = store('installation', 'deleted', OLD, 5);
    await run(deleted);
    expectLost('installation_deleted');
    expect(steps.slice(0, 3)).toEqual(['lock', 'lock installations', 'lock connections']);
    expect(installations).toEqual([]);
    // The same delivery again is one change.
    await run(deleted);
    expect(record).toHaveBeenCalledOnce();
    expect(publishToUsers).not.toHaveBeenCalled();
  });

  it('leaves a newer installation alone, however late it comes', async () => {
    await run(created(NEW, 5, REPO));
    await run(store('installation', 'deleted', OLD, 9));
    expectKept(NEW);
    expect(installations).toMatchObject([{ id: NEW }]);
  });
});

describe('the App is installed again (UL-1024)', () => {
  it('moves the connection when the new installation has the repository', async () => {
    await run(created(NEW, 5, 3n, REPO));
    expectKept(NEW);
    expect(installations).toMatchObject([{ id: NEW, createdAt: at(5), suspendedAt: null }]);
  });

  it('ends it when the repository is not in the new one', async () => {
    await run(created(NEW, 5, 3n));
    expectLost('reinstalled_without_repository');
    // No row that nothing can reach.
    expect(installations).toEqual([]);
  });

  it('does not touch another account', async () => {
    installations[0]!.accountId = 10n;
    await run(created(NEW, 5, REPO));
    expectKept(OLD);
    expect(installations).toHaveLength(1);
  });

  it('an old event does not pull the connection back to its installation', async () => {
    // Connected through an installation made after the one this event is about.
    await run(created(NEW, -5, REPO));
    expectKept(OLD);
  });

  it('does not move it to an installation that is removed already', async () => {
    const first = created(NEW, 5, REPO);
    await run(store('installation', 'deleted', NEW, 6));
    await run(first);
    expectLost('reinstalled_without_repository');
  });

  it('does not move it when the repository was taken away meanwhile', async () => {
    const first = created(NEW, 5, REPO);
    await run(list('removed', NEW, 6));
    expectKept(OLD);
    await run(first);
    expectLost('reinstalled_without_repository');
  });

  it('carries a suspension that came first', async () => {
    const first = created(NEW, 5, REPO);
    store('installation', 'suspend', NEW, 6);
    await run(first);
    expect(installations).toMatchObject([{ id: NEW, suspendedAt: at(6) }]);
  });

  it('decides nothing without the list of repositories', async () => {
    const event = created(NEW, 5);
    delete event.payload.repositories;
    await expect(run(event)).rejects.toThrow('has no list of repositories');
    expectKept(OLD);
  });
});

describe('the installation loses a repository (UL-1024)', () => {
  it('ends its connection', async () => {
    await run(list('removed', OLD, 5));
    expectLost('repository_removed');
    expect(steps.slice(0, 3)).toEqual(['lock', 'lock installations', 'lock connections']);
    expect(installations).toHaveLength(1);
  });

  it.each([
    ['another repository', () => list('removed', OLD, 5, 3n)],
    ['another installation', () => list('removed', NEW, 5)],
  ])('changes nothing for %s', async (_label, event) => {
    await run(event());
    expectKept(OLD);
  });

  it('an old removal does not end a newer connection', async () => {
    const removal = list('removed', OLD, 5);
    Object.assign(repos[0]!, { createdAt: at(6) });
    await run(removal);
    expectKept(OLD);
  });

  it('nor one that has had an event since', async () => {
    const removal = list('removed', OLD, 5);
    Object.assign(repos[0]!, { githubUpdatedAt: at(6) });
    await run(removal);
    expectKept(OLD);
  });

  it('nor one whose repository was given back since', async () => {
    const removal = list('removed', OLD, 5);
    list('added', OLD, 6);
    await run(removal);
    expectKept(OLD);
  });
});

describe('the App is suspended (UL-1024)', () => {
  it('stores it, or that it is over, and keeps the connection', async () => {
    const suspend = store('installation', 'suspend', OLD, 5);
    await run(suspend);
    expect(suspendWhere).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { suspendedAt: at(5) } }),
    );
    // Not over a row or an event that is newer than it.
    expect(suspendWhere.mock.lastCall).toMatchObject([
      {
        where: {
          id: OLD,
          createdAt: { lte: at(5) },
          repos: {
            none: { OR: [{ githubUpdatedAt: { gt: at(5) } }, { createdAt: { gt: at(5) } }] },
          },
        },
      },
    ]);
    store('installation', 'unsuspend', OLD, 6);
    // The old one again, after the newer.
    await run(suspend);
    expect(suspendWhere).toHaveBeenLastCalledWith({
      where: { id: OLD },
      data: { suspendedAt: null },
    });
    expectKept(OLD);
  });

  it('an event that happened after it proves that it is over', async () => {
    installations[0]!.suspendedAt = at(5);
    await repository.applyResumed(OLD, deliveryIdOf(at(7)));
    expect(steps).toEqual(['lock']);
    // Not over a suspension stored meanwhile.
    expect(suspendWhere).toHaveBeenCalledExactlyOnceWith({
      where: { id: OLD, suspendedAt: { lt: at(6) } },
      data: { suspendedAt: null },
    });
  });

  // Each of them reached us at 12:30, long after the suspension.
  it.each([
    ['from before it', at(5), deliveryIdOf(at(4))],
    ['too close to it to tell', at(5), deliveryIdOf(at(6))],
    ['of an unknown time', at(5), 'f3b5a3f0-9c1f-4bcd-8abc-4c9367dc0958'],
    ['of an active installation', null, deliveryIdOf(at(7))],
  ])('an event %s writes nothing', async (_label, suspendedAt, deliveryId) => {
    installations[0]!.suspendedAt = suspendedAt;
    await repository.applyResumed(OLD, deliveryId);
    expect(steps).toEqual([]);
    expect(suspendWhere).not.toHaveBeenCalled();
  });
});

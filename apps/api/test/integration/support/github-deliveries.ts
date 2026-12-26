// `pull_request` deliveries for the GitHub specs (UL-322, UL-325): stored as the route stores them
// and given to the worker's processor directly, so each test decides the order.
import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import { beforeEach, vi } from 'vitest';
import { PrismaService } from '../../../src/core/prisma/prisma.service.js';
import type { Prisma, PrismaClient } from '../../../src/generated/prisma/client.js';
import { GithubDeliveryRepository } from '../../../src/modules/github/github-delivery.repository.js';
import type { GithubWebhookJob } from '../../../src/modules/github/github-delivery.service.js';
import type { GithubEventRouter } from '../../../src/modules/github/github-event-router.js';
import {
  type GithubDeliveryResult,
  GithubWebhookProcessor,
} from '../../../src/modules/github/github-webhook.processor.js';
import { PullRequestEventsHandler } from '../../../src/modules/github/pull-requests/pull-request-events.handler.js';
import {
  type AppliedPullRequestEvent,
  PullRequestsRepository,
} from '../../../src/modules/github/pull-requests/pull-requests.repository.js';
import { fixtureBody } from '../../fixtures/github-webhooks/send.js';
import { waitingOn } from './locks.js';
import type { Stand } from './stand.js';
import { LOCK_HOLD_TIMEOUT_MS, WAIT, waitFor } from './wait.js';

// The ids of the fixtures.
const REPO = 186853002;
const INSTALLATION = 1;

export interface Change {
  /** The second of `updated_at`. */
  at?: number;
  number?: number;
  repoId?: number;
  installationId?: number;
  fullName?: string;
  /** Fields of `pull_request`. */
  pr?: Record<string, unknown>;
}

/** Two installations of the App and two projects of one workspace, `WEB` and `APP`: their ids. */
export async function createGithubProjects(prisma: PrismaClient): Promise<string[]> {
  await prisma.githubInstallation.createMany({
    data: [INSTALLATION, 2].map((id) => ({
      id,
      accountId: 1000 + id,
      accountLogin: `acme-${String(id)}`,
      accountType: 'Organization',
    })),
  });
  const slug = `it-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const workspace = await prisma.workspace.create({ data: { name: slug, slug } });
  const projects: string[] = [];
  for (const key of ['WEB', 'APP']) {
    const { id } = await prisma.project.create({
      data: { workspaceId: workspace.id, key, name: key },
    });
    projects.push(id);
  }
  return projects;
}

/** Connects the repository of the fixtures. */
export function connectRepository(
  db: Prisma.TransactionClient,
  projectId: string,
  // Before the events of these tests.
  time: { githubUpdatedAt?: Date } = { githubUpdatedAt: new Date('2025-01-01T00:00:00Z') },
) {
  return db.projectRepo.create({
    data: {
      projectId,
      installationId: INSTALLATION,
      repoId: REPO,
      fullName: 'Codertocat/Hello-World',
      isPrivate: false,
      ...time,
    },
  });
}

/** Call it after `useStand`: it builds the processor anew before each test. */
export function useGithubDeliveries(stand: Stand) {
  let deliveries: GithubDeliveryRepository;
  let processor: GithubWebhookProcessor;
  let transactions: number;
  const applied: (AppliedPullRequestEvent | null)[] = [];

  beforeEach(() => {
    const prisma = stand.apps[0]!.get(PrismaService);
    transactions = 0;
    applied.length = 0;
    const counting = {
      $transaction: (write: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
        transactions += 1;
        return prisma.$transaction(write);
      },
    } as unknown as PrismaService;
    const repository = new PullRequestsRepository(counting);
    const applyEvent = repository.applyEvent.bind(repository);
    repository.applyEvent = async (event) => {
      const result = await applyEvent(event);
      applied.push(result);
      return result;
    };
    const handler = new PullRequestEventsHandler(repository);
    deliveries = new GithubDeliveryRepository(prisma);
    processor = new GithubWebhookProcessor(deliveries, {
      handlersFor: () => [handler],
    } as unknown as GithubEventRouter);
  });

  /** Stores a delivery made from the `opened` fixture and returns its id. */
  async function store(action: string, change: Change = {}): Promise<string> {
    const payload = JSON.parse(fixtureBody('pull-request-opened').toString('utf8')) as {
      action: string;
      repository: Record<string, unknown>;
      pull_request: Record<string, unknown>;
    };
    payload.action = action;
    payload.repository.id = change.repoId ?? REPO;
    if (change.fullName) payload.repository.full_name = change.fullName;
    Object.assign(payload.pull_request, {
      number: change.number ?? 2,
      updated_at: `2026-01-01T00:00:0${String(change.at ?? 1)}Z`,
      ...change.pr,
    });
    const deliveryId = randomUUID();
    await stand.prisma.githubDelivery.create({
      data: {
        deliveryId,
        event: 'pull_request',
        action,
        installationId: change.installationId ?? INSTALLATION,
        payload: payload as unknown as Prisma.InputJsonValue,
      },
    });
    return deliveryId;
  }

  function run(deliveryId: string, attempt = 1): Promise<GithubDeliveryResult> {
    return processor.process({
      data: { deliveryId, event: 'pull_request' },
      attemptsMade: attempt - 1,
      opts: { attempts: 5 },
    } as unknown as Job<GithubWebhookJob>);
  }

  /**
   * Holds `write` uncommitted until the delivery waits for it, then runs `whileWaiting` and
   * commits.
   */
  async function overtaken(
    write: (tx: Prisma.TransactionClient) => Promise<unknown>,
    deliveryId: string,
    whileWaiting?: (deliveryPid: number) => Promise<void>,
  ): Promise<GithubDeliveryResult> {
    const { result } = await stand.prisma.$transaction(
      async (tx) => {
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await write(tx);
        const pending = run(deliveryId);
        pending.catch(() => undefined);
        const pid = await waitFor(async () => {
          const waiting = await waitingOn(stand.prisma, holder!.pid);
          if (waiting === null) throw new Error('The delivery does not wait for the held row yet');
          return waiting;
        });
        await whileWaiting?.(pid);
        return { result: pending };
      },
      // `whileWaiting` can hold a second wait: such a test takes `caseTimeout(2)`.
      { timeout: LOCK_HOLD_TIMEOUT_MS + (whileWaiting ? WAIT.timeout : 0) },
    );
    return result;
  }

  return {
    store,
    run,
    overtaken,
    deliver: async (action: string, change?: Change) => run(await store(action, change)),
    /** The next attempt does all its work and then fails before the delivery is settled. */
    failOnceBeforeDone(): void {
      vi.spyOn(deliveries, 'settle').mockRejectedValueOnce(new Error('unreachable'));
    },
    /** Transactions the events of this test took so far: a deadlock adds one, for its retry. */
    transactions: () => transactions,
    /** What the last event did. */
    lastApplied: () => applied.at(-1) ?? null,
  };
}

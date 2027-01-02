// Deliveries about pull requests for the GitHub specs (UL-322, UL-325, UL-323): stored as the route stores them
// and given to the worker's processor directly, so each test decides the order.
import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import { beforeEach, vi } from 'vitest';
import { AccessService } from '../../../src/core/access/access.service.js';
import { AuditRepository } from '../../../src/core/audit/audit.repository.js';
import { AuditService } from '../../../src/core/audit/audit.service.js';
import { OutboxRepository } from '../../../src/core/outbox/outbox.repository.js';
import { OutboxService } from '../../../src/core/outbox/outbox.service.js';
import { PrismaService } from '../../../src/core/prisma/prisma.service.js';
import type { Prisma, PrismaClient } from '../../../src/generated/prisma/client.js';
import { GithubDeliveryRepository } from '../../../src/modules/github/github-delivery.repository.js';
import type { GithubWebhookJob } from '../../../src/modules/github/github-delivery.service.js';
import {
  GITHUB_EVENT_STEPS,
  type GithubEventHandler,
} from '../../../src/modules/github/github-events.js';
import type { GithubEventRouter } from '../../../src/modules/github/github-event-router.js';
import {
  type GithubDeliveryResult,
  GithubWebhookProcessor,
} from '../../../src/modules/github/github-webhook.processor.js';
import {
  InstallationHandler,
  InstallationRepositoriesHandler,
  LostConnections,
} from '../../../src/modules/github/installation-events.handler.js';
import { InstallationEventsRepository } from '../../../src/modules/github/installation-events.repository.js';
import type { PeopleScope } from '../../../src/core/realtime/relay-message.js';
import type { RealtimePublisher } from '../../../src/core/realtime/realtime-publisher.js';
import { AutomaticMovesRepository } from '../../../src/modules/github/pull-requests/automatic-moves.repository.js';
import { CheckSuiteHandler } from '../../../src/modules/github/pull-requests/check-suite.handler.js';
import { PullRequestEventsHandler } from '../../../src/modules/github/pull-requests/pull-request-events.handler.js';
import { PullRequestMessageRepository } from '../../../src/modules/github/pull-requests/pull-request-message.repository.js';
import { PullRequestMessageService } from '../../../src/modules/github/pull-requests/pull-request-message.service.js';
import { PullRequestReviewHandler } from '../../../src/modules/github/pull-requests/pull-request-review.handler.js';
import { PullRequestStatusRepository } from '../../../src/modules/github/pull-requests/pull-request-status.repository.js';
import {
  type AppliedPullRequestEvent,
  PullRequestsRepository,
} from '../../../src/modules/github/pull-requests/pull-requests.repository.js';
import { TaskPullRequestsNotifier } from '../../../src/modules/github/pull-requests/task-pull-requests.notifier.js';
import { TaskPullRequestsRepository } from '../../../src/modules/github/pull-requests/task-pull-requests.repository.js';
import { ReviewRequestNotificationsRepository } from '../../../src/modules/github/pull-requests/review-request-notifications.repository.js';
import { NotificationCenterService } from '../../../src/modules/notifications/notification-center.service.js';
import { NotificationEventsService } from '../../../src/modules/notifications/notification-events.service.js';
import { NotificationLevelRepository } from '../../../src/modules/notifications/notification-level.repository.js';
import { NotificationService } from '../../../src/modules/notifications/notification.service.js';
import { NotificationsRepository } from '../../../src/modules/notifications/notifications.repository.js';
import { fixtureBody } from '../../fixtures/github-webhooks/send.js';
import { waitingOn } from './locks.js';
import type { Stand } from './stand.js';
import { LOCK_HOLD_TIMEOUT_MS, WAIT, waitFor } from './wait.js';

// The ids of the fixtures.
const REPO = 186853002;
const INSTALLATION = 1;

const DEFAULT_START = Date.UTC(2026, 0, 1);

export interface Change {
  /** The second of `updated_at`. */
  at?: number;
  number?: number;
  repoId?: number;
  installationId?: number;
  /** A random one otherwise, which tells no time. */
  deliveryId?: string;
  fullName?: string;
  /** Fields of `pull_request`. */
  pr?: Record<string, unknown>;
  /** Whom `review_requested` or `review_request_removed` is about. */
  reviewer?: number;
  /** Who sends the event; the account of the fixture otherwise. */
  sender?: number;
}

/** A `submitted` or `dismissed` review; user 7 reviews and `at` is the second it was submitted in. */
export interface ReviewChange {
  at?: number;
  number?: number;
  repoId?: number;
  installationId?: number;
  user?: number;
  /** The same review keeps its id when it is dismissed. */
  id?: number;
}

/** A finished suite of pull request 2; `at` is the second it finished in. */
export interface SuiteChange {
  at?: number;
  /** The pull requests the event names, all of the repository `baseRepoId`. */
  numbers?: number[];
  baseRepoId?: number;
  repoId?: number;
  id?: number;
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

/** An event sent to the readers of a project's tasks. */
export interface Published {
  projectId: string;
  event: string;
  payload: unknown;
  /** The moves by GitHub that another connection saw at that moment. */
  committed: number;
}

/** An event sent to the people of a channel. */
export interface Announced {
  scope: PeopleScope;
  event: string;
  payload: unknown;
  /** The messages about pull requests that another connection saw at that moment. */
  committed: number;
}

/** An event sent to the rooms of these users. */
export interface Signalled {
  userIds: readonly string[];
  event: string;
  payload: unknown;
}

/** An event sent to one room. */
export interface Live {
  room: string;
  event: string;
  payload: unknown;
}

/** Call it after `useStand`: it builds the processor anew before each test. */
export function useGithubDeliveries(stand: Stand) {
  let deliveries: GithubDeliveryRepository;
  let processor: GithubWebhookProcessor;
  let transactions: number;
  let messageTransactions: number;
  let start = DEFAULT_START;
  const second = (at: number) => new Date(start + at * 1000).toISOString().replace('.000Z', 'Z');
  const applied: (AppliedPullRequestEvent | null)[] = [];
  const published: Published[] = [];
  const announced: Announced[] = [];
  const signalled: Signalled[] = [];
  const live: Live[] = [];

  beforeEach(() => {
    const prisma = stand.apps[0]!.get(PrismaService);
    transactions = 0;
    messageTransactions = 0;
    start = DEFAULT_START;
    applied.length = 0;
    published.length = 0;
    announced.length = 0;
    signalled.length = 0;
    live.length = 0;
    const counted = (count: () => void) =>
      ({
        $transaction: (write: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
          count();
          return prisma.$transaction(write);
        },
      }) as unknown as PrismaService;
    const counting = counted(() => (transactions += 1));
    const access = stand.apps[0]!.get(AccessService);
    const outbox = new OutboxService(new OutboxRepository(counting));
    const notifications = new NotificationsRepository(prisma);
    const repository = new PullRequestsRepository(
      counting,
      outbox,
      new ReviewRequestNotificationsRepository(
        access,
        new NotificationService(notifications, new NotificationLevelRepository(prisma), outbox),
      ),
    );
    const applyEvent = repository.applyEvent.bind(repository);
    repository.applyEvent = async (event) => {
      const result = await applyEvent(event);
      applied.push(result);
      return result;
    };
    const statuses = new PullRequestStatusRepository(counting);
    const realtime = {
      publishToTaskReaders: async (
        { projectId }: { projectId: string },
        event: string,
        payload: unknown,
      ) => {
        const committed = await stand.prisma.taskEvent.count({ where: { actorType: 'GITHUB' } });
        published.push({ projectId, event, payload, committed });
      },
      publishToPeople: async (scope: PeopleScope, event: string, payload: unknown) => {
        const committed = await stand.prisma.message.count({ where: { kind: 'GITHUB' } });
        announced.push({ scope, event, payload, committed });
      },
      publishToUsers: (userIds: readonly string[], event: string, payload: unknown) => {
        signalled.push({ userIds, event, payload });
      },
      publish: (room: string, event: string, payload: unknown) => {
        live.push({ room, event, payload });
      },
    } as unknown as RealtimePublisher;
    const messages = new PullRequestMessageService(
      new PullRequestMessageRepository(counted(() => (messageTransactions += 1))),
      realtime,
    );
    const tasks = new TaskPullRequestsNotifier(
      new TaskPullRequestsRepository(prisma),
      access,
      realtime,
    );
    const installations = new InstallationEventsRepository(
      prisma,
      new AuditService(new AuditRepository()),
    );
    const connections = new LostConnections(access, realtime);
    const handlers: Record<string, GithubEventHandler> = {
      pull_request: new PullRequestEventsHandler(
        repository,
        new AutomaticMovesRepository(prisma),
        messages,
        realtime,
        tasks,
        new NotificationEventsService(
          new NotificationCenterService(notifications, access, realtime),
          notifications,
          realtime,
        ),
      ),
      pull_request_review: new PullRequestReviewHandler(statuses, messages, tasks),
      check_suite: new CheckSuiteHandler(statuses, messages, tasks),
      installation: new InstallationHandler(installations, connections),
      installation_repositories: new InstallationRepositoriesHandler(installations, connections),
    };
    deliveries = new GithubDeliveryRepository(prisma);
    processor = new GithubWebhookProcessor(
      deliveries,
      { handlersFor: (event: string) => [handlers[event]!] } as unknown as GithubEventRouter,
      installations,
    );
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
      updated_at: second(change.at ?? 1),
      ...change.pr,
    });
    const reviewer =
      change.reviewer === undefined ? {} : { requested_reviewer: { id: change.reviewer } };
    const sender = change.sender === undefined ? {} : { sender: { id: change.sender } };
    return insert(
      'pull_request',
      action,
      { ...payload, ...reviewer, ...sender },
      change.installationId,
      undefined,
      change.deliveryId,
    );
  }

  async function insert(
    event: string,
    action: string,
    payload: object,
    installationId = INSTALLATION,
    receivedAt?: Date,
    deliveryId: string = randomUUID(),
  ): Promise<string> {
    await stand.prisma.githubDelivery.create({
      data: {
        deliveryId,
        event,
        action,
        installationId,
        payload: payload,
        receivedAt,
      },
    });
    return deliveryId;
  }

  /** Stores a review delivery made from its fixture and returns its id. */
  function storeReview(
    state: 'approved' | 'changes_requested' | 'commented' | 'dismissed',
    {
      at = 1,
      number = 2,
      repoId = REPO,
      installationId,
      user = 7,
      id = 100 + at,
    }: ReviewChange = {},
  ): Promise<string> {
    const payload = JSON.parse(fixtureBody('pull-request-review-submitted').toString('utf8')) as {
      action: string;
      repository: Record<string, unknown>;
      pull_request: Record<string, unknown>;
      review: Record<string, unknown> & { user: Record<string, unknown> };
    };
    payload.action = state === 'dismissed' ? 'dismissed' : 'submitted';
    payload.repository.id = repoId;
    payload.pull_request.number = number;
    payload.review.user.id = user;
    Object.assign(payload.review, { id, state, submitted_at: second(at) });
    return insert('pull_request_review', payload.action, payload, installationId);
  }

  /** Stores a `check_suite` delivery made from its fixture and returns its id. */
  function storeSuite(
    sha: string,
    conclusion: string,
    { at = 1, numbers = [2], baseRepoId = REPO, repoId = REPO, id = 1 }: SuiteChange = {},
  ): Promise<string> {
    const payload = JSON.parse(fixtureBody('check-suite-completed').toString('utf8')) as {
      repository: Record<string, unknown>;
      check_suite: Record<string, unknown>;
    };
    payload.repository.id = repoId;
    Object.assign(payload.check_suite, {
      id,
      head_sha: sha,
      conclusion,
      updated_at: second(at),
      pull_requests: numbers.map((number) => ({ number, base: { repo: { id: baseRepoId } } })),
    });
    return insert('check_suite', 'completed', payload);
  }

  function run(deliveryId: string, attempt = 1): Promise<GithubDeliveryResult> {
    return processor.process({
      data: { deliveryId, event: 'pull_request', steps: GITHUB_EVENT_STEPS },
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
    /** Stores any delivery as it is given, received now unless `receivedAt` says when. */
    insert,
    /** GitHub's time of the second `at` in this test, as an event carries it. */
    second,
    /** Moves second 0 of the events; it is the start of 2026 otherwise. */
    startAt(time: number): void {
      start = Math.floor(time / 1000) * 1000;
    },
    storeReview,
    storeSuite,
    run,
    overtaken,
    deliver: async (action: string, change?: Change) => run(await store(action, change)),
    review: async (...review: Parameters<typeof storeReview>) => run(await storeReview(...review)),
    finish: async (...suite: Parameters<typeof storeSuite>) => run(await storeSuite(...suite)),
    /** The next attempt does all its work and then fails before the delivery is settled. */
    failOnceBeforeDone(): void {
      vi.spyOn(deliveries, 'settle').mockRejectedValueOnce(new Error('unreachable'));
    },
    /** Transactions the events of this test took so far: a deadlock adds one, for its retry. */
    transactions: () => transactions,
    /** The same for the transactions that post or change the message (UL-330, UL-331). */
    messageTransactions: () => messageTransactions,
    /** What was sent to the readers of the tasks in this test so far. */
    published: () => published,
    /** What was sent to the people of a channel in this test so far. */
    announced: () => announced,
    /** What was sent to people by name in this test so far (UL-333). */
    signalled: () => signalled,
    /** What was sent to a room in this test so far: new notifications (UL-346). */
    live: () => live,
    /** What the last event did. */
    lastApplied: () => applied.at(-1) ?? null,
  };
}

// The release of a provider pause and raised limits (UL-848) on real Postgres, Redis and BullMQ,
// with a provider of this file. Run with `pnpm test:integration`.
//
// A platform admin in Admin Mode ends a pause, and the jobs that slept for it run at once, each with
// one call. What was counted stays counted, and the provider's next 429 pauses again.
import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DelayedError, type Job, type Queue, Worker } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiGateKey } from '@app/contracts';
import { AccessService } from '../../src/core/access/access.service.js';
import { AuditService } from '../../src/core/audit/audit.service.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { type QueueName, QUEUES } from '../../src/core/queue/queue-names.js';
import type { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { PlatformRole } from '../../src/generated/prisma/client.js';
import { AiCancelBus } from '../../src/modules/ai/ai-cancel.bus.js';
import type { AiEmbedder } from '../../src/modules/ai/ai-embedder.js';
import { AiGenerateProcessor } from '../../src/modules/ai/ai-generate.processor.js';
import {
  AI_GENERATE_JOB,
  AI_PRIORITY,
  type AiGenerateJob,
  aiGenerateJobOptions,
  type AiPriority,
} from '../../src/modules/ai/ai-priority.js';
import { AiRequestsRepository } from '../../src/modules/ai/ai-requests.repository.js';
import { AiScopeAccess } from '../../src/modules/ai/ai-scope-access.js';
import { AiTokenBudget } from '../../src/modules/ai/ai-token-budget.js';
import { noModelRests } from '../../src/modules/ai/ai-model-rest.testing.js';
import { sleepAtGate } from '../../src/modules/ai/gate-sleep.js';
import { AiIndexProcessor } from '../../src/modules/ai/index/ai-index.processor.js';
import {
  AI_CHAT_GATE_KEY,
  AI_EMBED_GATE_KEY,
  ProviderGate,
  ProviderGateBusyError,
  ProviderGateUnavailableError,
} from '../../src/modules/ai/provider-gate.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization, openAdminMode } from './support/http.js';
import { useStand } from './support/stand.js';
import { caseTimeout, WAIT } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const REASON = 'The provider named a wrong Retry-After';
/** A window no real minute boundary can cross. */
const WINDOW_MS = 10_000_000_000_000;
const WINDOW_KEY = `ai:gate:${AI_CHAT_GATE_KEY}:m:0`;
const EPOCH_KEY = `ai:gate:${AI_CHAT_GATE_KEY}:epoch`;
const { BACKGROUND, USER_ACTION } = AI_PRIORITY;

/** The requests the provider of this file was asked for, and how many of the next ones it refuses. */
const calls: string[] = [];
let throttle = 0;
/** The requests that embed their text first, as a question does. */
const embedding = new Set<string>();
const cleanups: (() => unknown)[] = [];

beforeEach(async () => {
  calls.length = 0;
  throttle = 0;
  embedding.clear();
  await Promise.all(stand.apps.map((app) => app.get(SettingsService).reload()));
  // The gate forgets a spent day at midnight UTC: a test must not start right before it.
  const leftMs = DAY - (Date.now() % DAY);
  if (leftMs < 5_000) await new Promise((resolve) => setTimeout(resolve, leftMs + 100));
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const redisUrl = () => stand.apps[0]!.get(ConfigService).getOrThrow<string>('REDIS_URL');
const queue = (name: QueueName = QUEUES.aiGenerate) =>
  stand.apps[0]!.get<Queue>(getQueueToken(name));
const repository = () => new AiRequestsRepository(stand.prisma as unknown as PrismaService);
const delayed = async (name?: QueueName) => (await queue(name).getJobs(['delayed'])).length;

function gateOf(settings: SettingsService = settingsStub()): ProviderGate {
  const gate = new ProviderGate(redisUrl(), settings, { windowMs: WINDOW_MS });
  cleanups.push(() => {
    gate.onApplicationShutdown();
  });
  return gate;
}

function work(name: QueueName, run: (job: Job, token?: string) => Promise<unknown>): void {
  const worker = new Worker(name, run, { connection: { url: redisUrl() }, concurrency: 2 });
  cleanups.push(() => worker.close());
}

/** The worker of `ai.generate`; its handler takes a slot and counts the call, as AiProvider does. */
function startWorker(gate: ProviderGate): void {
  const app = stand.apps[0]!;
  const rows = repository();
  const bus = new AiCancelBus(app.get(ConfigService));
  cleanups.push(() => {
    bus.onApplicationShutdown();
  });
  const processor = new AiGenerateProcessor(
    rows,
    new AiScopeAccess(rows, app.get(AccessService)),
    { publish: () => undefined } as unknown as RealtimePublisher,
    bus,
    [
      {
        kind: 'CATCHUP',
        run: async ({ request }) => {
          if (embedding.has(request.id)) {
            const first = await gate.acquire(AI_EMBED_GATE_KEY, request.priority as AiPriority);
            if (!first.allowed) throw new ProviderGateBusyError(first, AI_EMBED_GATE_KEY);
          }
          const slot = await gate.acquire(AI_CHAT_GATE_KEY, request.priority as AiPriority);
          if (!slot.allowed) throw new ProviderGateBusyError(slot);
          calls.push(request.id);
          if (throttle > 0) {
            throttle -= 1;
            const retryInMs = await gate.throttled(AI_CHAT_GATE_KEY, HOUR);
            throw new ProviderGateBusyError({ reason: 'cooldown', retryInMs });
          }
          return {
            result: { text: 'ok', sufficient: true, citations: [] },
            ...{ model: 'fake', tokensIn: 1, tokensOut: 1 },
          };
        },
      },
    ],
    gate,
    new MetricsService(),
    app.get(SettingsService),
    app.get(AiTokenBudget),
    noModelRests,
  );
  work(QUEUES.aiGenerate, (job, token) => processor.process(job as Job<AiGenerateJob>, token));
}

/** A channel the seeded author reads; `store` keeps a request QUEUED, `request` queues it too. */
async function team() {
  const slug = `ul848-${randomUUID().slice(0, 8)}`;
  const member = { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' as const } };
  const workspace = await stand.prisma.workspace.create({
    data: {
      ...{ name: slug, slug, members: member },
      projects: { create: { key: 'WEB', name: 'Website', members: member } },
    },
    include: { projects: { select: { id: true } } },
  });
  const projectId = workspace.projects[0]!.id;
  const channel = await stand.prisma.channel.create({
    data: {
      ...{ type: 'PUBLIC', name: 'general', createdById: DEFAULT_AUTHOR_ID },
      ...{ workspaceId: workspace.id, projectId },
    },
    select: { id: true },
  });

  async function store(priority: AiPriority): Promise<string> {
    const { row } = await repository().insertOrFind({
      ...{ userId: DEFAULT_AUTHOR_ID, workspaceId: workspace.id, projectId, channelId: channel.id },
      ...{ rootMessageId: null, kind: 'CATCHUP', question: null, priority },
      scope: { type: 'CHANNEL', workspaceSlug: slug, channelId: channel.id } as never,
      clientRequestId: randomUUID(),
    });
    return row.id;
  }
  async function request(priority: AiPriority = BACKGROUND): Promise<string> {
    const id = await store(priority);
    const data = { requestId: id };
    await queue().add(AI_GENERATE_JOB, data, aiGenerateJobOptions(id, priority));
    return id;
  }
  return { store, request };
}

async function statuses(): Promise<Record<string, number>> {
  const rows = await stand.prisma.aiRequest.findMany({ select: { status: true } });
  const counts: Record<string, number> = {};
  for (const { status } of rows) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
}

async function send(
  app: INestApplication,
  method: string,
  path: string,
  header: string | null,
  body: unknown,
) {
  const response = await fetch(`${await app.getUrl()}/api/admin${path}`, {
    method,
    headers: {
      ...(header ? { authorization: header } : {}),
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const release = (
  header: string | null,
  body: object = { key: AI_CHAT_GATE_KEY, reason: REASON },
  app = stand.apps[0]!,
) => send(app, 'POST', '/ai/gate/release', header, body);

async function createUser(extra: Record<string, unknown> = {}): Promise<string> {
  const { id } = await stand.prisma.user.create({
    data: {
      ...{ name: 'someone', email: `${randomUUID()}@users.invalid`, passwordHash: '!' },
      ...{ emailVerifiedAt: new Date(), ...extra },
    },
    select: { id: true },
  });
  return id;
}

/** A platform admin, in Admin Mode unless told otherwise. */
async function admin(inMode = true) {
  const platformRole = PlatformRole.PLATFORM_ADMIN;
  const id = await createUser({ totpEnabledAt: new Date(), platformRole });
  const header = await authorization(stand.apps[0]!, id);
  if (inMode) await openAdminMode(stand.prisma, header);
  return { id, header };
}

const journal = (action = 'admin.ai_gate.release') =>
  stand.prisma.auditLog.findMany({ where: { action } });

/** Every record about a release, in the order they were written. */
const journaled = async () => {
  const where = { action: { startsWith: 'admin.ai_gate.' } };
  const records = await stand.prisma.auditLog.findMany({ where, orderBy: { id: 'asc' } });
  return records.map(({ action }) => action.slice('admin.ai_gate.'.length));
};

/** Both keys a long pause leaves. */
async function isPaused(key: AiGateKey): Promise<boolean> {
  const today = String(Math.floor(Date.now() / DAY));
  const keys = [`ai:gate:${key}:cooldown`, `ai:gate:${key}:out:${today}`];
  return (await stand.redis.exists(keys)) === keys.length;
}

describe('POST /api/admin/ai/gate/release', () => {
  it('ends the pause of its key only, keeps the counters and is journaled', async () => {
    const gate = gateOf();
    await gate.acquire(AI_CHAT_GATE_KEY, USER_ACTION);
    await gate.throttled(AI_CHAT_GATE_KEY, undefined);
    await gate.cooldown(AI_CHAT_GATE_KEY, 2 * DAY);
    await gate.cooldown(AI_EMBED_GATE_KEY, 2 * DAY);
    const { id, header } = await admin();

    const answer = await release(header);

    expect(answer).toMatchObject({
      status: 200,
      body: { key: AI_CHAT_GATE_KEY, daySpent: true, woken: 0 },
    });
    expect(answer.body.pauseMs).toBeGreaterThan(DAY);
    expect(await gate.peek(AI_CHAT_GATE_KEY, USER_ACTION)).toMatchObject({ allowed: true });
    expect(await isPaused(AI_EMBED_GATE_KEY)).toBe(true);
    expect(await stand.redis.get(WINDOW_KEY)).toBe('1');
    const day = `ai:gate:${AI_CHAT_GATE_KEY}:d:${String(Math.floor(Date.now() / DAY))}`;
    expect(await stand.redis.get(day)).toBe('1');
    expect(await stand.redis.exists(`ai:gate:${AI_CHAT_GATE_KEY}:backoff`)).toBe(0);
    const records = await journal();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      ...{ actorUserId: id, targetType: 'ai_gate', targetId: AI_CHAT_GATE_KEY, reason: REASON },
      before: { daySpent: true },
      after: { pauseMs: 0, daySpent: false },
    });
    const [request] = await journal('admin.ai_gate.release_requested');
    expect(request).toMatchObject({ actorUserId: id, targetId: AI_CHAT_GATE_KEY, reason: REASON });
    expect(records[0]!.meta).toMatchObject({ requestAuditId: request!.id });
    expect(await journaled()).toEqual(['release_requested', 'release']);
  });

  it('ends nothing when its request cannot be recorded', async () => {
    await gateOf().cooldown(AI_CHAT_GATE_KEY, HOUR);
    const { header } = await admin();
    vi.spyOn(stand.apps[0]!.get(AuditService), 'record').mockRejectedValueOnce(new Error('away'));

    expect((await release(header)).status).toBe(500);
    expect(await isPaused(AI_CHAT_GATE_KEY)).toBe(true);
    expect(await journaled()).toEqual([]);
  });

  it('is for a platform admin in Admin Mode only, with a known key and a reason', async () => {
    const gate = gateOf();
    await gate.cooldown(AI_CHAT_GATE_KEY, HOUR);
    const outsider = await authorization(stand.apps[0]!, await createUser());

    expect((await release(null)).status).toBe(401);
    expect((await release(outsider)).status).toBe(404);
    expect(await release((await admin(false)).header)).toMatchObject({
      status: 403,
      body: { code: 'platform.admin_mode_required' },
    });
    const { header } = await admin();
    for (const body of [
      { key: 'chat:ws:1', reason: REASON },
      { key: '*', reason: REASON },
      { reason: REASON },
      { key: AI_CHAT_GATE_KEY, reason: '  ' },
      { key: AI_CHAT_GATE_KEY },
    ]) {
      expect((await release(header, body)).status).toBe(400);
    }

    expect(await isPaused(AI_CHAT_GATE_KEY)).toBe(true);
    expect(await stand.redis.get(EPOCH_KEY)).toBeNull();
    expect(await journaled()).toEqual([]);
  });

  it('answers 503 without Redis, and the journal says that it failed', async () => {
    const gate = gateOf();
    await gate.cooldown(AI_CHAT_GATE_KEY, HOUR);
    const { header } = await admin();
    vi.spyOn(stand.apps[0]!.get(ProviderGate), 'release').mockRejectedValueOnce(
      new ProviderGateUnavailableError(),
    );

    expect(await release(header)).toMatchObject({
      status: 503,
      body: { code: 'service.unavailable' },
    });
    expect(await journaled()).toEqual(['release_requested', 'release_failed']);
    expect(await isPaused(AI_CHAT_GATE_KEY)).toBe(true);
  });
});

describe('the jobs that sleep for a pause', () => {
  it(
    'run at once after releases by two instances, each with one call',
    async () => {
      const { request } = await team();
      const gate = gateOf();
      await gate.cooldown(AI_CHAT_GATE_KEY, 6 * HOUR);
      for (let i = 0; i < 5; i += 1) await request();
      startWorker(gate);
      await expect.poll(() => delayed(), WAIT).toBe(5);
      const { header } = await admin();

      const answers = await Promise.all(stand.apps.map((app) => release(header, undefined, app)));

      expect(answers.map(({ status }) => status)).toEqual([200, 200]);
      await expect.poll(statuses, WAIT).toEqual({ DONE: 5 });
      expect(new Set(calls).size).toBe(5);
      expect(calls).toHaveLength(5);
      expect(await journal()).toHaveLength(2);
    },
    caseTimeout(2),
  );

  it(
    'are paused again by the next 429, and sleep on without a release',
    async () => {
      const { request } = await team();
      const gate = gateOf();
      await gate.cooldown(AI_CHAT_GATE_KEY, 6 * HOUR);
      const id = await request();
      startWorker(gate);
      await expect.poll(() => delayed(), WAIT).toBe(1);
      throttle = 1;

      await release((await admin()).header);

      await expect.poll(() => calls, WAIT).toEqual([id]);
      await expect.poll(() => delayed(), WAIT).toBe(1);
      expect(await isPaused(AI_CHAT_GATE_KEY)).toBe(true);
      // Woken without a release: a step of its long sleep.
      const job = (await queue().getJob(id))!;
      const started = job.attemptsStarted;
      await job.promote();
      await expect
        .poll(async () => (await queue().getJob(id))?.attemptsStarted, WAIT)
        .toBe(started + 1);
      await expect.poll(() => delayed(), WAIT).toBe(1);
      expect(calls).toEqual([id]);
      expect((await queue().getJob(id))?.attemptsMade).toBe(0);
    },
    caseTimeout(5),
  );

  it(
    'wake also when the release comes between the refusal and the sleep',
    async () => {
      const { request } = await team();
      const gate = gateOf();
      await gate.cooldown(AI_CHAT_GATE_KEY, 6 * HOUR);
      const { header } = await admin();
      let woken: unknown;
      // Asked for the place of a refused request, while its job is still active.
      vi.spyOn(gate, 'estimateWaitMs').mockImplementationOnce(async () => {
        woken = (await release(header)).body.woken;
        return undefined;
      });
      const id = await request();
      startWorker(gate);

      await expect.poll(statuses, WAIT).toEqual({ DONE: 1 });
      expect(woken).toBe(0);
      expect(calls).toEqual([id]);
    },
    caseTimeout(1),
  );

  it(
    'wake when an older worker had put them to sleep',
    async () => {
      const { request } = await team();
      const gate = gateOf();
      await gate.cooldown(AI_CHAT_GATE_KEY, 6 * HOUR);
      const id = await request();
      startWorker(gate);
      await expect.poll(() => delayed(), WAIT).toBe(1);
      const job = (await queue().getJob(id))!;
      const { requestId, notBefore } = job.data as { requestId: string; notBefore: number };
      expect(notBefore).toBeGreaterThan(Date.now());
      await job.updateData({ requestId, notBefore });

      await release((await admin()).header);

      await expect.poll(statuses, WAIT).toEqual({ DONE: 1 });
      expect(calls).toEqual([id]);
    },
    caseTimeout(2),
  );

  it(
    'wake only when their own gate is released',
    async () => {
      const { request } = await team();
      const gate = gateOf();
      await gate.cooldown(AI_EMBED_GATE_KEY, 6 * HOUR);
      const question = await request();
      embedding.add(question);
      startWorker(gate);
      await expect.poll(() => delayed(), WAIT).toBe(1);
      await gate.cooldown(AI_CHAT_GATE_KEY, 6 * HOUR);
      const other = await request();
      await expect.poll(() => delayed(), WAIT).toBe(2);
      const starts = async (id: string) => (await queue().getJob(id))?.attemptsStarted;
      const { header } = await admin();

      const embed = await release(header, { key: AI_EMBED_GATE_KEY, reason: REASON });

      expect(embed.body).toMatchObject({ woken: 1 });
      // The question goes on to the gate of the chat, and sleeps there.
      await expect.poll(() => starts(question), WAIT).toBe(2);
      await expect.poll(() => delayed(), WAIT).toBe(2);
      expect(await starts(other)).toBe(1);

      expect((await release(header)).body).toMatchObject({ woken: 2 });
      await expect.poll(statuses, WAIT).toEqual({ DONE: 2 });
      expect([...calls].sort()).toEqual([question, other].sort());
    },
    caseTimeout(5),
  );

  it.each<[QueueName, AiGateKey]>([
    [QUEUES.standupSummarize, AI_CHAT_GATE_KEY],
    [QUEUES.aiIndex, AI_EMBED_GATE_KEY],
  ])(
    'wake in the queue %s as well, its processor replaced by a probe for the summaries',
    async (name, key) => {
      const gate = gateOf();
      await gate.cooldown(key, 6 * HOUR);
      const done: string[] = [];
      const ask = async () => {
        const slot = await gate.acquire(key, BACKGROUND);
        if (!slot.allowed) throw new ProviderGateBusyError(slot, key);
        done.push(name);
      };
      const index = new AiIndexProcessor(
        [{ job: 'probe', run: () => ask().then(() => ({ outcome: 'DONE' as const })) }],
        { configured: true } as AiEmbedder,
        settingsStub(),
        new MetricsService(),
        gate,
      );
      work(name, async (job, token) => {
        if (name === QUEUES.aiIndex)
          return index.process(job as Job<Record<string, string>>, token);
        const epoch = await gate.epoch(key);
        try {
          await ask();
        } catch {
          await sleepAtGate(job, token, HOUR, gate, { key, epoch });
          throw new DelayedError();
        }
      });
      await queue(name).add('probe', {});
      // It waits for more changes, not for the gate.
      await queue(name).add('probe', {}, { delay: HOUR });
      await expect
        .poll(async () => {
          const jobs = await queue(name).getJobs(['delayed']);
          return jobs.map(({ attemptsStarted }) => attemptsStarted).sort();
        }, WAIT)
        .toEqual([0, 1]);

      const answer = await release((await admin()).header, { key, reason: REASON });

      expect(answer.body).toMatchObject({ key, woken: 1 });
      await expect.poll(() => done, WAIT).toEqual([name]);
      expect(await delayed(name)).toBe(1);
    },
    caseTimeout(2),
  );
});

describe('the line', () => {
  it(
    'is joined once by a request that finds more waiting than there are calls left',
    async () => {
      const { store, request } = await team();
      const gate = gateOf(
        settingsStub({ 'ai.shared_limits': { rpm: 20, rpd: 1000, backgroundShare: 1 } }),
      );
      // Two older ones that sleep: their jobs are of no interest here.
      await store(USER_ACTION);
      await store(USER_ACTION);
      await stand.redis.set(WINDOW_KEY, '19');
      const id = await request(USER_ACTION);
      startWorker(gate);

      await expect.poll(() => delayed(), WAIT).toBe(1);
      expect(calls).toEqual([]);
      const job = (await queue().getJob(id))!;
      expect(job).toMatchObject({ attemptsStarted: 1, attemptsMade: 0 });
      // Its turn: it runs, whoever is still ahead.
      await job.updateData({ requestId: id });
      await job.promote();

      await expect.poll(() => calls, WAIT).toEqual([id]);
      await expect.poll(statuses, WAIT).toEqual({ DONE: 1, QUEUED: 2 });
    },
    caseTimeout(3),
  );
});

// Last: the next test would begin with the limits going back up.
describe('the setting ai.shared_limits', () => {
  it(
    'wakes the waiting jobs when the day gets longer, and nobody when it gets shorter',
    async () => {
      const { header } = await admin();
      const set = (rpd: number) =>
        send(stand.apps[0]!, 'PUT', '/settings/ai.shared_limits', header, {
          // Under the defaults, so that the first change raises nothing.
          value: { rpm: 10, rpd, backgroundShare: 0.3 },
          reason: REASON,
        });
      const settings = stand.apps[0]!.get(SettingsService);
      const limitOf = () => settings.get('ai.shared_limits').rpd;
      expect((await set(2)).status).toBe(200);
      await expect.poll(limitOf, WAIT).toBe(2);
      // The worker of this test reads the settings of the first app.
      const gate = gateOf(settings);
      for (let i = 0; i < 2; i += 1) await gate.acquire(AI_CHAT_GATE_KEY, USER_ACTION);
      const { request } = await team();
      for (let i = 0; i < 3; i += 1) await request(USER_ACTION);
      startWorker(gate);
      await expect.poll(() => delayed(), WAIT).toBe(3);
      const epoch = await stand.redis.get(EPOCH_KEY);

      expect((await set(1)).status).toBe(200);
      await expect.poll(limitOf, WAIT).toBe(1);
      expect(await stand.redis.get(EPOCH_KEY)).toBe(epoch);
      expect(await delayed()).toBe(3);
      expect(calls).toEqual([]);

      expect((await set(50)).status).toBe(200);
      await expect.poll(statuses, WAIT).toEqual({ DONE: 3 });
      expect(calls).toHaveLength(3);
    },
    caseTimeout(4),
  );
});

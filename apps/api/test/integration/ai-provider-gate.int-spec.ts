// The provider gate (UL-539) on real Postgres, Redis and BullMQ, against a fake OpenAI-compatible
// server. Run with `pnpm test:integration`.
//
// Over the shared limit a request is not sent and does not fail: it stays QUEUED with a place in
// the queue and runs when the window frees, without spending an attempt. A provider 429 pauses its
// key only; a spent day refuses new interactive requests and keeps background ones waiting.
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { type Job, type Queue, Worker } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AiQuotaExhaustedResponse, AiRequest, AiScope } from '@app/contracts';
import { AccessService } from '../../src/core/access/access.service.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import type { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { AiCancelBus } from '../../src/modules/ai/ai-cancel.bus.js';
import { AiGenerateProcessor } from '../../src/modules/ai/ai-generate.processor.js';
import {
  AI_GENERATE_JOB,
  AI_PRIORITY,
  type AiGenerateJob,
  aiGenerateJobOptions,
  type AiPriority,
} from '../../src/modules/ai/ai-priority.js';
import { AiProvider } from '../../src/modules/ai/ai-provider.js';
import { AiRequestsRepository } from '../../src/modules/ai/ai-requests.repository.js';
import { AiScopeAccess } from '../../src/modules/ai/ai-scope-access.js';
import { AiTokenBudget } from '../../src/modules/ai/ai-token-budget.js';
import { noModelRests } from '../../src/modules/ai/ai-model-rest.testing.js';
import { AI_CHAT_GATE_KEY, ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { caseTimeout, WAIT } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

/** A window no real minute boundary can cross; a test frees it by deleting its counter. */
const WINDOW_MS = 10_000_000_000_000;
const WINDOW_KEY = `ai:gate:${AI_CHAT_GATE_KEY}:m:0`;
const ANSWER = { text: 'All quiet.', sufficient: true, citations: [] };

/** The times the fake provider was called, and how many of the next calls answer 429. */
const calls: number[] = [];
let throttle = 0;
let server: Server;
let baseURL = '';

beforeAll(async () => {
  server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      calls.push(Date.now());
      if (throttle > 0) {
        throttle -= 1;
        response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3' });
        response.end(JSON.stringify({ error: { message: 'slow down' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'chatcmpl-int',
          object: 'chat.completion',
          created: 0,
          model: 'fake-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: JSON.stringify({ text: ANSWER.text }) },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const cleanups: (() => unknown)[] = [];

beforeEach(() => {
  calls.length = 0;
  throttle = 0;
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function redisUrl(): string {
  return stand.apps[0]!.get(ConfigService).getOrThrow<string>('REDIS_URL');
}

function gate(limits = { rpm: 20, rpd: 1000, backgroundShare: 0.3 }, windowMs = WINDOW_MS) {
  const settings = settingsStub({ 'ai.shared_limits': limits });
  const created = new ProviderGate(redisUrl(), settings, { windowMs });
  cleanups.push(() => {
    created.onApplicationShutdown();
  });
  return created;
}

function provider(providerGate: ProviderGate, key?: string) {
  const config = { baseURL, apiKey: 'int-test-key', defaultModel: 'fake-model' };
  return new AiProvider(config, providerGate, key);
}

const chat = (client: AiProvider, priority: AiPriority) =>
  client.chat({
    messages: [{ role: 'user', content: 'hello' }],
    schema: z.object({ text: z.string() }),
    schemaName: 'answer',
    priority,
  });

function queue(): Queue<AiGenerateJob> {
  return stand.apps[0]!.get<Queue<AiGenerateJob>>(getQueueToken(QUEUES.aiGenerate));
}

function repository(): AiRequestsRepository {
  return new AiRequestsRepository(stand.prisma as unknown as PrismaService);
}

/** The processor behind a real BullMQ worker, its handler calling the fake provider. */
function startWorker(providerGate: ProviderGate, concurrency: number) {
  const app = stand.apps[0]!;
  const rows = repository();
  const client = provider(providerGate);
  const bus = new AiCancelBus(app.get(ConfigService));
  const processor = new AiGenerateProcessor(
    rows,
    new AiScopeAccess(rows, app.get(AccessService)),
    { publish: () => undefined } as unknown as RealtimePublisher,
    bus,
    [
      {
        kind: 'CATCHUP',
        run: async ({ request }) => {
          const answer = await chat(client, request.priority as AiPriority);
          return { ...answer, result: ANSWER };
        },
      },
    ],
    providerGate,
    new MetricsService(),
    app.get(SettingsService),
    app.get(AiTokenBudget),
    noModelRests,
  );
  const worker = new Worker<AiGenerateJob>(
    QUEUES.aiGenerate,
    (job, token) => processor.process(job, token),
    { connection: { url: redisUrl() }, concurrency },
  );
  cleanups.push(async () => {
    await worker.close();
    bus.onApplicationShutdown();
  });
}

/** The seeded author's workspace with one channel they read; `request` stores and queues. */
async function team() {
  const slug = `ul539-${randomUUID().slice(0, 8)}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
        },
      },
    },
    include: { projects: { select: { id: true } } },
  });
  const channel = await stand.prisma.channel.create({
    data: {
      type: 'PUBLIC',
      name: 'general',
      createdById: DEFAULT_AUTHOR_ID,
      workspaceId: workspace.id,
      projectId: workspace.projects[0]!.id,
    },
    select: { id: true },
  });
  const scope = AiScope.parse({ type: 'CHANNEL', workspaceSlug: slug, channelId: channel.id });

  /** Stored and queued as POST does, without its per-user limit. */
  async function request(priority: AiPriority = AI_PRIORITY.INTERACTIVE): Promise<string> {
    const access = new AiScopeAccess(repository(), stand.apps[0]!.get(AccessService));
    // Without the type of the channel, which has no column.
    const { workspaceId, projectId, channelId, rootMessageId } = await access.resolve(
      DEFAULT_AUTHOR_ID,
      scope,
    );
    const { row } = await repository().insertOrFind({
      userId: DEFAULT_AUTHOR_ID,
      ...{ workspaceId, projectId, channelId, rootMessageId },
      kind: 'CATCHUP',
      scope,
      question: null,
      clientRequestId: randomUUID(),
      priority,
    });
    await queue().add(
      AI_GENERATE_JOB,
      { requestId: row.id },
      aiGenerateJobOptions(row.id, priority),
    );
    return row.id;
  }

  return { scope, request };
}

async function call(method: string, path: string, json?: unknown) {
  const app = stand.apps[0]!;
  const response = await fetch(`${await app.getUrl()}/api/ai/requests${path}`, {
    method,
    headers: {
      authorization: await authorization(app, DEFAULT_AUTHOR_ID),
      ...(json === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

async function statuses(): Promise<Record<string, number>> {
  const rows = await stand.prisma.aiRequest.findMany({ select: { status: true } });
  const counts: Record<string, number> = {};
  for (const { status } of rows) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
}

const delayed = (): Promise<Job<AiGenerateJob>[]> => queue().getJobs(['delayed']);

describe('the shared minute limit', () => {
  it(
    'sends 20 of 25, keeps the rest QUEUED in line and runs them in the next window',
    async () => {
      const { request } = await team();
      const ids: string[] = [];
      for (let i = 0; i < 25; i += 1) ids.push(await request());
      startWorker(gate(), 4);

      await expect.poll(statuses, WAIT).toEqual({ DONE: 20, QUEUED: 5 });
      await expect.poll(async () => (await delayed()).length, WAIT).toBe(5);
      expect(calls).toHaveLength(20);
      const waiting = await delayed();
      expect(waiting.map((job) => job.attemptsMade)).toEqual([0, 0, 0, 0, 0]);
      const reads = await Promise.all(waiting.map((job) => call('GET', `/${job.data.requestId}`)));
      const places = reads.map((read) => AiRequest.parse(read.body));
      expect(places.map((place) => place.position).sort()).toEqual([1, 2, 3, 4, 5]);
      expect(places.every((place) => (place.etaMs ?? 0) > 0)).toBe(true);

      // A request cancelled while it waits leaves the queue at once.
      const cancelled = waiting[0]!.data.requestId;
      expect((await call('POST', `/${cancelled}/cancel`)).status).toBe(200);
      expect(await queue().getJob(cancelled)).toBeUndefined();

      await stand.redis.del(WINDOW_KEY);
      for (const job of waiting.slice(1)) await job.promote();

      await expect.poll(statuses, WAIT).toEqual({ DONE: 24, CANCELLED: 1 });
      expect(calls).toHaveLength(24);
      const attempts = await Promise.all(
        ids.filter((id) => id !== cancelled).map(async (id) => await queue().getJob(id)),
      );
      // One run each: waiting spent nothing.
      expect(attempts.every((job) => job?.attemptsMade === 1)).toBe(true);
    },
    caseTimeout(3),
  );

  it('is one limit for every process', async () => {
    const limits = { rpm: 20, rpd: 1000, backgroundShare: 0.3 };
    const [one, two] = [gate(limits), gate(limits)];
    const first = await Promise.all(
      Array.from({ length: 20 }, () => one.acquire(AI_CHAT_GATE_KEY, AI_PRIORITY.INTERACTIVE)),
    );
    expect(first.every((decision) => decision.allowed)).toBe(true);
    expect(await two.acquire(AI_CHAT_GATE_KEY, AI_PRIORITY.INTERACTIVE)).toMatchObject({
      allowed: false,
      reason: 'minute',
    });
  });

  it('leaves people the rest of a window background work may not use', async () => {
    const limited = gate();
    const background = await Promise.all(
      Array.from({ length: 7 }, () => limited.acquire(AI_CHAT_GATE_KEY, AI_PRIORITY.BACKGROUND)),
    );
    expect(background.filter((decision) => decision.allowed)).toHaveLength(6);
    expect(await limited.acquire(AI_CHAT_GATE_KEY, AI_PRIORITY.INTERACTIVE)).toEqual({
      allowed: true,
    });
  });

  it('counts a call refused for the day against neither window', async () => {
    const limited = gate({ rpm: 20, rpd: 1, backgroundShare: 0.3 });
    await limited.acquire(AI_CHAT_GATE_KEY, AI_PRIORITY.INTERACTIVE);

    const refused = await limited.acquire(AI_CHAT_GATE_KEY, AI_PRIORITY.INTERACTIVE);

    expect(refused).toMatchObject({ allowed: false, reason: 'day' });
    expect(await stand.redis.get(WINDOW_KEY)).toBe('1');
    const resetAt = refused.allowed ? 0 : (refused.resetAt ?? 0);
    expect(resetAt % 86_400_000).toBe(0);
  });
});

describe('a provider 429', () => {
  it(
    'pauses the jobs of its key for Retry-After and no other key',
    async () => {
      const { request } = await team();
      await request();
      await request();
      throttle = 1;
      const shared = gate({ rpm: 20, rpd: 1000, backgroundShare: 0.3 }, 60_000);
      startWorker(shared, 1);

      await expect.poll(async () => (await delayed()).length, WAIT).toBe(2);
      expect(calls).toHaveLength(1);
      expect(await shared.peek(AI_CHAT_GATE_KEY, AI_PRIORITY.INTERACTIVE)).toMatchObject({
        allowed: false,
        reason: 'cooldown',
      });
      await chat(provider(shared, 'chat:other'), AI_PRIORITY.INTERACTIVE);
      expect(calls).toHaveLength(2);

      await expect.poll(statuses, WAIT).toEqual({ DONE: 2 });
      expect(calls).toHaveLength(4);
      // Nothing of the paused key went out before Retry-After: 3 (a little slack for timers).
      expect(calls[2]! - calls[0]!).toBeGreaterThanOrEqual(2_900);
    },
    caseTimeout(2),
  );
});

const DAY_MS = 86_400_000;
const nextMidnight = () => (Math.floor(Date.now() / DAY_MS) + 1) * DAY_MS;

/** The gate forgets a spent day at midnight UTC: a test must not start right before it. */
async function clearOfMidnight(): Promise<void> {
  const leftMs = nextMidnight() - Date.now();
  if (leftMs < 5_000) await new Promise((resolve) => setTimeout(resolve, leftMs + 100));
}

describe('a spent day', () => {
  beforeEach(clearOfMidnight);

  it('lasts as long as a provider pause that crosses midnight', async () => {
    const limited = gate();
    await limited.cooldown(AI_CHAT_GATE_KEY, 48 * 3_600_000);

    const refused = await limited.peek(AI_CHAT_GATE_KEY, AI_PRIORITY.INTERACTIVE);

    expect(refused).toMatchObject({ allowed: false, reason: 'day' });
    expect(refused.allowed ? 0 : refused.retryInMs).toBeGreaterThan(47 * 3_600_000);
  });

  it('refuses a new interactive request and keeps a background one waiting', async () => {
    const { scope, request } = await team();
    const stored = { kind: 'CATCHUP', scope, clientRequestId: randomUUID() };
    expect((await call('POST', '', stored)).status).toBe(201);
    await queue().obliterate({ force: true });
    // A pause this long is how the gate learns the provider's day is spent.
    const shared = gate();
    const pauseMs = 6 * 60_000;
    const midnight = nextMidnight();
    const pauseEnd = Date.now() + pauseMs;
    await shared.cooldown(AI_CHAT_GATE_KEY, pauseMs);

    const refused = await call('POST', '', { ...stored, clientRequestId: randomUUID() });
    expect(refused.status).toBe(429);
    const body = AiQuotaExhaustedResponse.parse(refused.body);
    // Midnight UTC exactly, or the end of the pause when it lasts longer (a run after 23:54 UTC).
    const slackMs = pauseEnd > midnight - 1_000 ? 2_000 : 0;
    const lateMs = Date.parse(body.resetAt) - Math.max(midnight, pauseEnd);
    expect(Math.abs(lateMs)).toBeLessThanOrEqual(slackMs);
    expect(refused.headers.get('retry-after')).toBe(String(Math.ceil(body.retryAfterMs / 1000)));
    // A retry of a stored request still gets it.
    expect((await call('POST', '', stored)).status).toBe(201);
    await queue().obliterate({ force: true });
    await stand.prisma.aiRequest.deleteMany();

    const background = await request(AI_PRIORITY.BACKGROUND);
    startWorker(shared, 1);

    await expect.poll(async () => (await delayed()).length, WAIT).toBe(1);
    expect(await statuses()).toEqual({ QUEUED: 1 });
    expect((await queue().getJob(background))?.attemptsMade).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

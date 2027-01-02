// The model chain (UL-548) on real Postgres, Redis and BullMQ, against a fake OpenAI-compatible
// server. Run with `pnpm test:integration`.
//
// A model whose upstream refuses, or that is down, costs the user nothing: the same job asks the
// next one, and a breaker in Redis keeps every worker off the first for a while. Our own key's
// limit is not a model's fault: the job waits and no other model is asked.
import type { OwnProvider } from '../../src/modules/ai/ai-own-provider.js';
import { ownProvidersStub } from '../../src/modules/ai/ai-own-provider.testing.js';
import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { type Job, type Queue, Worker } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AiScope } from '@app/contracts';
import { AccessService } from '../../src/core/access/access.service.js';
import type { WorkerEnv } from '../../src/core/config/worker-env.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import type { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { AiCancelBus } from '../../src/modules/ai/ai-cancel.bus.js';
import { AiGenerateProcessor } from '../../src/modules/ai/ai-generate.processor.js';
import { AiModelBreaker } from '../../src/modules/ai/ai-model-breaker.js';
import { AiModelChain } from '../../src/modules/ai/ai-model-chain.js';
import { AiModelChainRepository } from '../../src/modules/ai/ai-model-chain.repository.js';
import {
  AI_GENERATE_JOB,
  AI_GENERATION_TIMEOUT_MS,
  AI_PRIORITY,
  type AiGenerateJob,
  aiGenerateJobOptions,
  type AiPriority,
} from '../../src/modules/ai/ai-priority.js';
import { AiProvider } from '../../src/modules/ai/ai-provider.js';
import { AI_CATALOG_SYNC_EVERY_MS } from '../../src/modules/ai/catalog/ai-catalog-sync.processor.js';
import { AiRequestsRepository } from '../../src/modules/ai/ai-requests.repository.js';
import { AiRequestsService } from '../../src/modules/ai/ai-requests.service.js';
import { AiScopeAccess } from '../../src/modules/ai/ai-scope-access.js';
import { AiTokenBudget } from '../../src/modules/ai/ai-token-budget.js';
import { AiModelRest } from '../../src/modules/ai/ai-model-rest.js';
import { noModelRests } from '../../src/modules/ai/ai-model-rest.testing.js';
import { AI_CHAT_GATE_KEY, ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import {
  FAKE_USAGE,
  FakeChat,
  type FakeReply,
  fails,
  failsIn200,
  key429,
  moderated,
  says,
  unknownModel,
  upstream429,
} from '../fixtures/fake-chat.js';
import { useStand } from './support/stand.js';
import { caseTimeout, WAIT } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const ONE = 'vendor/one:free';
const TWO = 'vendor/two:free';
const ENV_MODEL = 'env-model';
/** Unique, so that a leak cannot hide behind a common word. */
const PROMPT = 'int-prompt-text-ul548-9d3e';
const COOLDOWN_MS = 60_000;
const NOT_JSON = says('Sure! Here it is');

const shared = new FakeChat(says(JSON.stringify({ text: 'All quiet.' })));

beforeAll(() => shared.start());
afterAll(() => shared.stop());

const cleanups: (() => unknown)[] = [];

beforeEach(() => {
  shared.reset();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const prisma = () => stand.prisma as unknown as PrismaService;
const redisUrl = () => stand.apps[0]!.get(ConfigService).getOrThrow<string>('REDIS_URL');

function gate(rpm = 1000): ProviderGate {
  // A window no real minute boundary can cross, and limits no test reaches.
  const settings = settingsStub({
    'ai.shared_limits': { rpm, rpd: 1000, backgroundShare: 0.3 },
  });
  const created = new ProviderGate(redisUrl(), settings, { windowMs: 10_000_000_000_000 });
  cleanups.push(() => {
    created.onApplicationShutdown();
  });
  return created;
}

function provider(
  baseURL = shared.baseURL,
  gateKey?: string,
  rpm?: number,
  timeoutMs?: number,
): AiProvider {
  return new AiProvider(
    { baseURL, apiKey: 'int-test-key', defaultModel: ENV_MODEL, timeoutMs },
    gate(rpm),
    gateKey,
  );
}

/** The fake server stands in for OpenRouter: the chain is for the catalog's own endpoint only. */
const openRouter = {
  get: () => 'https://openrouter.ai/api/v1',
} as unknown as ConfigService<WorkerEnv, true>;

/** A chain as one worker has it: with Redis clients of its own. */
function chain(
  breakerUrl = redisUrl(),
  rpm?: number,
  timeoutMs?: number,
  own: OwnProvider | null = null,
): AiModelChain {
  const settings = settingsStub({
    'ai.breaker': { failureThreshold: 5, cooldownSeconds: COOLDOWN_MS / 1000 },
  });
  const breaker = new AiModelBreaker(breakerUrl, settings);
  cleanups.push(() => {
    breaker.onApplicationShutdown();
  });
  return new AiModelChain(
    provider(undefined, undefined, rpm, timeoutMs),
    new AiModelChainRepository(prisma(), openRouter),
    breaker,
    ownProvidersStub(own),
  );
}

function ask(from: AiModelChain, signal?: AbortSignal) {
  return from.chat({
    workspaceId: randomUUID(),
    messages: [{ role: 'user', content: PROMPT }],
    schema: z.object({ text: z.string() }),
    schemaName: 'answer',
    priority: AI_PRIORITY.INTERACTIVE,
    askedAt: new Date(),
    deadlineAt: performance.now() + AI_GENERATION_TIMEOUT_MS,
    countIn: () => Promise.resolve(),
    beforeSend: () => Promise.resolve(),
    signal,
  });
}

/** A switched-on model of the catalog; the first added comes first. */
let place = 0;
async function model(modelId: string, change: object = {}): Promise<void> {
  place += 1;
  await stand.prisma.aiModel.create({
    data: {
      provider: 'openrouter',
      modelId,
      displayName: modelId,
      contextLength: 100_000,
      isFree: true,
      supportedParameters: ['structured_outputs'],
      supportsStructuredOutputs: true,
      catalogSyncedAt: new Date(),
      enabled: true,
      priority: place,
      ...change,
    },
  });
}

const key = (modelId: string, name: string) => `ai:breaker:openrouter:${modelId}:${name}`;
const openFor = (modelId: string) => stand.redis.pTTL(key(modelId, 'open'));
const isOpen = async (modelId: string) => (await openFor(modelId)) > 0;
/** Ends the open time without waiting for it: the breaker is half-open. */
const elapse = (modelId: string) => stand.redis.del(key(modelId, 'open'));
const breakerKeys = () => stand.redis.keys('ai:breaker:*');

async function swallow(calls: number, from: AiModelChain): Promise<void> {
  for (let i = 0; i < calls; i += 1) await ask(from).catch(() => undefined);
}

function processor(using: AiModelChain): AiGenerateProcessor {
  const app = stand.apps[0]!;
  const rows = new AiRequestsRepository(prisma());
  const bus = new AiCancelBus(app.get(ConfigService));
  cleanups.push(() => {
    bus.onApplicationShutdown();
  });
  return new AiGenerateProcessor(
    rows,
    new AiScopeAccess(rows, app.get(AccessService)),
    { publish: () => undefined } as unknown as RealtimePublisher,
    bus,
    [
      {
        kind: 'CATCHUP',
        run: async ({ request, signal, deadlineAt, confirmAccess, countIn }) => {
          const { data, ...usage } = await using.chat({
            workspaceId: request.workspaceId,
            messages: [{ role: 'user', content: PROMPT }],
            schema: z.object({ text: z.string() }),
            schemaName: 'answer',
            priority: request.priority as AiPriority,
            askedAt: request.createdAt,
            deadlineAt,
            signal,
            countIn,
            beforeSend: confirmAccess,
          });
          return { ...usage, result: { text: data.text, sufficient: true, citations: [] } };
        },
      },
    ],
    gate(),
    new MetricsService(),
    app.get(SettingsService),
    app.get(AiTokenBudget),
    noModelRests,
  );
}

const queue = () => stand.apps[0]!.get<Queue<AiGenerateJob>>(getQueueToken(QUEUES.aiGenerate));

/** The processor behind a real BullMQ worker. */
function startWorker(using: AiModelChain): void {
  const target = processor(using);
  const worker = new Worker<AiGenerateJob>(
    QUEUES.aiGenerate,
    (job, token) => target.process(job, token),
    { connection: { url: redisUrl() }, concurrency: 1 },
  );
  cleanups.push(() => worker.close());
}

/** A stored request of the seeded author over a channel they read. */
async function request(priority: AiPriority = AI_PRIORITY.INTERACTIVE): Promise<string> {
  const slug = `ul548-${randomUUID().slice(0, 8)}`;
  const member = { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' as const } };
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: member,
      projects: { create: { key: 'WEB', name: 'Website', members: member } },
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
  const rows = new AiRequestsRepository(prisma());
  const access = new AiScopeAccess(rows, stand.apps[0]!.get(AccessService));
  // Without the type of the channel, which has no column.
  const { workspaceId, projectId, channelId, rootMessageId } = await access.resolve(
    DEFAULT_AUTHOR_ID,
    scope,
  );
  const { row } = await rows.insertOrFind({
    userId: DEFAULT_AUTHOR_ID,
    ...{ workspaceId, projectId, channelId, rootMessageId },
    kind: 'CATCHUP',
    scope,
    question: null,
    clientRequestId: randomUUID(),
    priority,
  });
  return row.id;
}

async function enqueue(priority: AiPriority = AI_PRIORITY.INTERACTIVE): Promise<string> {
  const id = await request(priority);
  await queue().add(AI_GENERATE_JOB, { requestId: id }, aiGenerateJobOptions(id, priority));
  return id;
}

const stored = (id: string) => stand.prisma.aiRequest.findUniqueOrThrow({ where: { id } });
const statusOf = async (id: string) => (await stored(id)).status;

const job = (requestId: string, attemptsMade = 0) =>
  ({ data: { requestId }, attemptsMade, opts: { attempts: 2 } }) as unknown as Job<AiGenerateJob>;

describe('a refusal of the model’s upstream', () => {
  it(
    'gets its answer from the next model in the same job, and later jobs skip the first',
    async () => {
      await model(ONE);
      await model(TWO);
      shared.script(ONE, upstream429());
      startWorker(chain());

      const first = await enqueue();
      await expect.poll(() => statusOf(first), WAIT).toBe('DONE');

      expect(shared.asked).toEqual([ONE, TWO]);
      expect(await stored(first)).toMatchObject({
        model: TWO,
        tokensIn: FAKE_USAGE.prompt_tokens,
        result: { text: 'All quiet.' },
      });
      await expect.poll(async () => (await queue().getJob(first))?.attemptsMade, WAIT).toBe(1);
      const left = await openFor(ONE);
      expect(left).toBeGreaterThan(0);
      expect(left).toBeLessThanOrEqual(COOLDOWN_MS);
      // The key itself is not paused: that would stop every model for everyone.
      expect(await stand.redis.exists(`ai:gate:${AI_CHAT_GATE_KEY}:cooldown`)).toBe(0);

      const second = await enqueue();
      await expect.poll(() => statusOf(second), WAIT).toBe('DONE');
      expect(shared.asked).toEqual([ONE, TWO, TWO]);
    },
    caseTimeout(3),
  );

  it('keeps the model closed off for the Retry-After it names', async () => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, upstream429('busy', 300));

    await ask(chain());

    const left = await openFor(ONE);
    expect(left).toBeGreaterThan(200_000);
    expect(left).toBeLessThanOrEqual(300_000);
  });
});

describe('an upstream refusal with no other model left', () => {
  it(
    'leaves the request in the queue until the breaker ends, without spending an attempt',
    async () => {
      await model(ONE);
      shared.script(ONE, upstream429());
      startWorker(chain());

      const id = await enqueue();
      await expect.poll(async () => (await queue().getJobs(['delayed'])).length, WAIT).toBe(1);
      expect(await statusOf(id)).toBe('QUEUED');
      const waiting = (await queue().getJob(id))!;
      expect(waiting.attemptsMade).toBe(0);
      // Only the model is paused, not the key.
      expect(await stand.redis.exists(`ai:gate:${AI_CHAT_GATE_KEY}:cooldown`)).toBe(0);

      await elapse(ONE);
      await waiting.promote();
      await expect.poll(() => statusOf(id), WAIT).toBe('DONE');
      expect(shared.asked).toEqual([ONE, ONE]);
    },
    caseTimeout(2),
  );

  it('waits for the shortest breaker, and hardly at all for a model not asked yet', async () => {
    const names = [ONE, TWO, 'vendor/three:free'];
    for (const [i, name] of names.entries()) {
      await model(name);
      shared.script(name, upstream429('busy', 300 - i * 100), upstream429('busy', 300));
    }
    const worker = chain();

    const error = await ask(worker).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ reason: 'models' });
    const { retryInMs } = error as { retryInMs: number };
    expect(retryInMs).toBeGreaterThan(50_000);
    expect(retryInMs).toBeLessThanOrEqual(100_000);

    await model('vendor/four:free');
    for (const name of names) await elapse(name);
    await expect(ask(worker)).rejects.toMatchObject({ retryInMs: 1_000 });
  });
});

describe('tokens of a run that goes back to the queue', () => {
  it(
    'are stored once, and the next run adds its own',
    async () => {
      await model(ONE);
      const { body } = failsIn200(429);
      shared.script(ONE, { status: 200, body: { ...(body as object), usage: FAKE_USAGE } });
      startWorker(chain());

      const id = await enqueue();
      await expect.poll(async () => (await queue().getJobs(['delayed'])).length, WAIT).toBe(1);
      expect(await stored(id)).toMatchObject({
        status: 'QUEUED',
        startedAt: null,
        tokensIn: FAKE_USAGE.prompt_tokens,
      });

      await elapse(ONE);
      await (await queue().getJob(id))!.promote();
      await expect.poll(() => statusOf(id), WAIT).toBe('DONE');
      expect((await stored(id)).tokensIn).toBe(2 * FAKE_USAGE.prompt_tokens);
    },
    caseTimeout(2),
  );
});

describe('the limit of our own key', () => {
  it(
    'leaves the request waiting in the queue and asks no other model',
    async () => {
      await model(ONE);
      await model(TWO);
      shared.script(ONE, key429(300));
      startWorker(chain());

      const id = await enqueue();
      await expect.poll(async () => (await queue().getJobs(['delayed'])).length, WAIT).toBe(1);

      expect(await statusOf(id)).toBe('QUEUED');
      expect((await queue().getJob(id))?.attemptsMade).toBe(0);
      expect(shared.asked).toEqual([ONE]);
      expect(await breakerKeys()).toEqual([]);
      expect(await stand.redis.exists(`ai:gate:${AI_CHAT_GATE_KEY}:cooldown`)).toBe(1);
    },
    caseTimeout(1),
  );

  it('makes the job wait after a model that was down too', async () => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, fails(503));
    shared.script(TWO, key429(300));

    await expect(ask(chain())).rejects.toMatchObject({ reason: 'cooldown', retryInMs: 300_000 });
  });
});

describe('an answer that is not the JSON we asked for', () => {
  it('is tried once more, on the next model', async () => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, NOT_JSON);
    const id = await request();

    expect(await processor(chain()).process(job(id))).toBe('DONE');

    expect(shared.asked).toEqual([ONE, TWO]);
    expect(await stored(id)).toMatchObject({
      model: TWO,
      tokensIn: 2 * FAKE_USAGE.prompt_tokens,
      tokensOut: 2 * FAKE_USAGE.completion_tokens,
    });
    expect(await isOpen(ONE)).toBe(false);
  });

  it('from both ends the request, with the tokens of both', async () => {
    await model(ONE);
    await model(TWO);
    await model('vendor/three:free');
    shared.script(ONE, NOT_JSON);
    shared.script(TWO, NOT_JSON);
    const id = await request();

    expect(await processor(chain()).process(job(id))).toBe('ERROR');

    expect(shared.asked).toEqual([ONE, TWO]);
    expect(await stored(id)).toMatchObject({
      status: 'ERROR',
      errorCode: 'ai.generation_failed',
      tokensIn: 2 * FAKE_USAGE.prompt_tokens,
      tokensOut: 2 * FAKE_USAGE.completion_tokens,
    });
  });
});

describe('a bad answer with no slot left for the next model', () => {
  it('ends the request with its tokens instead of asking the same model again', async () => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, NOT_JSON);
    const id = await request();

    expect(await processor(chain(undefined, 1)).process(job(id))).toBe('ERROR');

    expect(shared.asked).toEqual([ONE]);
    expect(await stored(id)).toMatchObject({
      errorCode: 'ai.generation_failed',
      model: ONE,
      tokensIn: FAKE_USAGE.prompt_tokens,
    });
  });
});

describe('a failure after the headers', () => {
  it.each([
    ['a body cut off half-way', { ...says('{"text":"half"}'), ends: 'cut' }],
    ['an error in a 200', failsIn200(502)],
  ] as [string, FakeReply][])('%s is a failure of the model', async (_name, reply) => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, reply);

    expect((await ask(chain())).model).toBe(TWO);
    expect(await stand.redis.get(key(ONE, 'failures'))).toBe('1');
  });

  it('an upstream 429 in a 200 opens the breaker, and never pauses the key', async () => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, failsIn200(429));

    expect((await ask(chain())).model).toBe(TWO);
    expect(await isOpen(ONE)).toBe(true);
    expect(await stand.redis.exists(`ai:gate:${AI_CHAT_GATE_KEY}:cooldown`)).toBe(0);
  });

  it('a body that never ends counts against its model and leaves the job its retry', async () => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, fails(503));
    shared.script(TWO, { ...says('{"text":"half"}'), ends: 'stalls' });
    const id = await request();

    await expect(processor(chain(undefined, undefined, 500)).process(job(id))).rejects.toThrow(
      'ai.provider_timeout',
    );

    expect(await statusOf(id)).toBe('QUEUED');
    expect(await stand.redis.get(key(TWO, 'failures'))).toBe('1');
  });
});

describe('a model the provider no longer has', () => {
  it('is out until the next catalog sync, and is not the one tried when all are open', async () => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, fails(404));
    shared.script(TWO, says('{"text":"ok"}'), upstream429());
    const worker = chain();

    expect((await ask(worker)).model).toBe(TWO);
    expect(await openFor(ONE)).toBeGreaterThan(AI_CATALOG_SYNC_EVERY_MS - 60_000);

    await swallow(1, worker);
    expect(await isOpen(TWO)).toBe(true);
    expect((await ask(worker)).model).toBe(TWO);
    expect(shared.countOf(ONE)).toBe(1);
  });
});

describe('a refusal that is about one model (UL-869)', () => {
  it('an unknown id takes the model out until the next catalog sync', async () => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, unknownModel(ONE));
    const worker = chain();

    expect((await ask(worker)).model).toBe(TWO);
    expect(await openFor(ONE)).toBeGreaterThan(AI_CATALOG_SYNC_EVERY_MS - 60_000);

    await ask(worker);
    expect(shared.asked).toEqual([ONE, TWO, TWO]);
  });

  it('a flagged text goes to the next model, and nobody else loses the first', async () => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, ...Array.from({ length: 5 }, () => moderated(PROMPT)));
    const worker = chain();

    for (let i = 0; i < 5; i += 1) expect((await ask(worker)).model).toBe(TWO);

    expect(await breakerKeys()).toEqual([]);
    expect((await ask(worker)).model).toBe(ONE);
  });

  it.each([400, 403])('a plain %i is ours: no other model is asked', async (status) => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, fails(status));
    const id = await request();

    expect(await processor(chain()).process(job(id))).toBe('ERROR');

    expect(shared.asked).toEqual([ONE]);
    expect(await breakerKeys()).toEqual([]);
  });
});

describe('the time told while every model rests (UL-869)', () => {
  const etaOf = async (id: string) =>
    (await stand.apps[0]!.get(AiRequestsService).getRequest(id, DEFAULT_AUTHOR_ID)).etaMs ?? 0;

  it(
    'is the rest of the models, for those in the line too, and then the sleep of the job itself',
    async () => {
      await model(ONE);
      await model(TWO);
      shared.script(ONE, upstream429('busy', 1_500));
      shared.script(TWO, upstream429('busy', 1_200));
      startWorker(chain());
      const asleep = await enqueue(AI_PRIORITY.USER_ACTION);
      await expect.poll(async () => (await queue().getJobs(['delayed'])).length, WAIT).toBe(1);
      // Stored, and its job has not run.
      const inLine = await request(AI_PRIORITY.USER_ACTION);

      for (const id of [asleep, inLine]) {
        const etaMs = await etaOf(id);
        expect(etaMs).toBeGreaterThan(1_100_000);
        // The sleeping one adds a random part of up to 250 ms.
        expect(etaMs).toBeLessThanOrEqual(1_200_250);
      }

      // A question waits no longer than its limit of ten minutes, and is told no more.
      const question = await etaOf(await request());
      expect(question).toBeGreaterThan(500_000);
      expect(question).toBeLessThanOrEqual(600_000);

      // One is back, but nothing wakes the job.
      await elapse(TWO);
      const left = await etaOf(asleep);
      expect(left).toBeGreaterThan(1_100_000);
      expect(left).toBeLessThanOrEqual(1_200_250);
      expect(await etaOf(inLine)).toBeLessThanOrEqual(120_000);
    },
    caseTimeout(2),
  );

  it('counts only a rest that a request would wait for', async () => {
    await model(ONE);
    await model(TWO);
    const rest = stand.apps[0]!.get(AiModelRest);
    expect(await rest.leftMs()).toBe(0);

    // Gone, then overloaded: the wait is for the second.
    await stand.redis.set(key(ONE, 'open'), 'gone', { PX: 6_000_000 });
    expect(await rest.leftMs()).toBe(0);
    await stand.redis.set(key(TWO, 'open'), 'upstream', { PX: 600_000 });
    expect(await rest.leftMs()).toBeGreaterThan(500_000);
    expect(await rest.leftMs()).toBeLessThanOrEqual(600_000);

    // Down or gone: the next request asks the model all the same, and is answered or fails.
    await stand.redis.set(key(TWO, 'open'), '1', { PX: 600_000 });
    expect(await rest.leftMs()).toBe(0);
    await stand.redis.set(key(TWO, 'open'), 'gone', { PX: 600_000 });
    expect(await rest.leftMs()).toBe(0);
  });
});

describe('an answer lost on the way (UL-869)', () => {
  it('keeps the reservation of the request, as nobody knows what it cost', async () => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, { ...says('{"text":"half"}'), ends: 'cut' });
    const keep = vi.spyOn(stand.apps[0]!.get(AiTokenBudget), 'keep');
    const id = await request();

    expect(await processor(chain()).process(job(id))).toBe('DONE');

    expect(keep).toHaveBeenCalledWith(id);
    expect(await stored(id)).toMatchObject({ model: TWO });
  });
});

describe('a bad answer before a model that is down', () => {
  it('ends the request at once: a second attempt would pay for it again', async () => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, NOT_JSON);
    shared.script(TWO, fails(503));
    const id = await request();

    expect(await processor(chain()).process(job(id))).toBe('ERROR');

    expect(shared.asked).toEqual([ONE, TWO]);
    expect(await stored(id)).toMatchObject({ model: ONE, tokensIn: FAKE_USAGE.prompt_tokens });
  });
});

describe('the breaker', () => {
  it('opens at the fifth failure in a row, not at the fourth', async () => {
    await model(ONE);
    const worker = chain();
    shared.script(ONE, ...Array.from({ length: 5 }, () => fails(503)));

    await swallow(4, worker);
    expect(await isOpen(ONE)).toBe(false);
    await swallow(1, worker);

    expect(shared.countOf(ONE)).toBe(5);
    const left = await openFor(ONE);
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(COOLDOWN_MS);
  });

  it('forgets failures at a success', async () => {
    await model(ONE);
    const four = Array.from({ length: 4 }, () => fails(503));
    shared.script(ONE, ...four, says('{"text":"ok"}'), ...four);

    await swallow(9, chain());

    expect(shared.countOf(ONE)).toBe(9);
    expect(await isOpen(ONE)).toBe(false);
  });

  it('is shared: a model one worker gave up on is skipped by the other', async () => {
    await model(ONE);
    await model(TWO);
    const [first, second] = [chain(), chain()];
    shared.script(ONE, ...Array.from({ length: 5 }, () => fails(503)));

    // Failures count together, whoever saw them.
    await swallow(3, first);
    await swallow(2, second);
    expect(shared.countOf(ONE)).toBe(5);

    expect((await ask(first)).model).toBe(TWO);
    expect((await ask(second)).model).toBe(TWO);
    expect(shared.countOf(ONE)).toBe(5);
  });

  it('tries the first model when every one is open', async () => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, upstream429());
    shared.script(TWO, upstream429());
    const worker = chain();
    await swallow(1, worker);
    expect(await Promise.all([isOpen(ONE), isOpen(TWO)])).toEqual([true, true]);

    expect((await ask(worker)).model).toBe(ONE);

    expect(shared.asked).toEqual([ONE, TWO, ONE]);
    // It answered, so it is back for everyone.
    expect(await isOpen(ONE)).toBe(false);
  });

  /** Two workers at once on a half-open model 1, whose answer waits until the other has ended. */
  async function probe(reply: FakeReply): Promise<string[]> {
    await model(ONE);
    await model(TWO);
    const workers = [chain(), chain()];
    shared.script(ONE, upstream429());
    await ask(workers[0]!);
    await elapse(ONE);
    shared.asked.length = 0;

    let answer: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    shared.script(ONE, async () => {
      await held;
      return reply;
    });
    const calls = workers.map((worker) => ask(worker));
    await Promise.race(calls);
    answer();
    return (await Promise.all(calls)).map((result) => result.model).sort();
  }

  it('lets one job through when its time is over, and closes at its success', async () => {
    expect(await probe(says('{"text":"back"}'))).toEqual([ONE, TWO]);

    expect(shared.countOf(ONE)).toBe(1);
    expect(await breakerKeys()).toEqual([key(ONE, 'opened')]);
  });

  it('opens for twice as long when that job fails', async () => {
    // One failure is enough here: the threshold counts for a closed breaker only.
    expect(await probe(fails(503))).toEqual([TWO, TWO]);

    expect(shared.countOf(ONE)).toBe(1);
    const left = await openFor(ONE);
    expect(left).toBeGreaterThan(1.5 * COOLDOWN_MS);
    expect(left).toBeLessThanOrEqual(2 * COOLDOWN_MS);
    expect(await stand.redis.exists(key(ONE, 'probe'))).toBe(0);
  });

  it('is not asked by a second job while the first one tries it, even as the only model', async () => {
    await model(ONE);
    const [first, second] = [chain(), chain()];
    shared.script(ONE, upstream429());
    await swallow(1, first);
    await elapse(ONE);

    let refusal: unknown;
    shared.script(ONE, async () => {
      refusal = await ask(second).catch((caught: unknown) => caught);
      return says('{"text":"back"}');
    });
    expect((await ask(first)).model).toBe(ONE);

    expect(refusal).toMatchObject({ reason: 'models', retryInMs: 10_000 });
    expect(shared.countOf(ONE)).toBe(2);
    expect(await breakerKeys()).toEqual([key(ONE, 'opened')]);
  });

  /** A call on model 1 that ends with `reply` after another worker's call opened its breaker. */
  async function overtaken(reply: FakeReply, ended: boolean): Promise<void> {
    await model(ONE);
    await model(TWO);
    const [slow, quick] = [chain(), chain()];
    shared.script(
      ONE,
      async () => {
        await ask(quick);
        if (ended) await elapse(ONE);
        return reply;
      },
      upstream429('busy', 300),
    );
    await ask(slow);
  }

  it('stays open at the success of a call that began before it opened', async () => {
    await overtaken(says('{"text":"late"}'), false);

    expect(await openFor(ONE)).toBeGreaterThan(200_000);
    expect(await stand.redis.get(key(ONE, 'step'))).toBe('1');
  });

  it.each([
    ['success', says('{"text":"late"}')],
    ['failure', upstream429()],
  ])('stays half-open at the late %s of such a call', async (_name, reply) => {
    await overtaken(reply, true);

    expect(await isOpen(ONE)).toBe(false);
    expect(await stand.redis.get(key(ONE, 'step'))).toBe('1');
  });

  it('stays closed at the late 429 of a call that began before it opened and recovered', async () => {
    await model(ONE);
    await model(TWO);
    const [slow, quick] = [chain(), chain()];
    shared.script(
      ONE,
      async () => {
        await ask(quick);
        await elapse(ONE);
        // The probe: the model is back.
        expect((await ask(quick)).model).toBe(ONE);
        return upstream429();
      },
      upstream429(),
      says('{"text":"back"}'),
    );

    expect((await ask(slow)).model).toBe(TWO);

    expect(await breakerKeys()).toEqual([key(ONE, 'opened')]);
    // Kept only as long as such a call can last.
    const left = await stand.redis.pTTL(key(ONE, 'opened'));
    expect(left).toBeGreaterThan(180_000);
    expect(left).toBeLessThanOrEqual(200_000);
  });

  it('gets its probe back from a job that learned nothing about the model', async () => {
    await model(ONE);
    await model(TWO);
    const worker = chain();
    shared.script(ONE, upstream429(), key429(1));
    await ask(worker);
    await elapse(ONE);

    await expect(ask(worker)).rejects.toMatchObject({ reason: 'cooldown' });

    expect(await stand.redis.exists(key(ONE, 'probe'))).toBe(0);
    expect(await stand.redis.exists(key(ONE, 'step'))).toBe(1);
  });

  it('is not needed for an answer: without its Redis the models are asked in order', async () => {
    await model(ONE);
    await model(TWO);
    shared.script(ONE, fails(503));

    expect((await ask(chain('redis://127.0.0.1:1'))).model).toBe(TWO);
    expect(shared.asked).toEqual([ONE, TWO]);
  });
});

describe('a breaker an admin set (UL-951)', () => {
  const first = { provider: 'openrouter', modelId: ONE };
  const admin = () => stand.apps[0]!.get(AiModelBreaker);

  it('keeps every worker off the model, and no answer of the model ends it', async () => {
    await model(ONE);
    await model(TWO);
    const workers = [chain(), chain()];
    shared.script(ONE, async () => {
      // While the model is answering.
      expect(await admin().set(first, 'open', false)).toBe('done');
      return says('{"text":"late"}');
    });
    expect((await ask(workers[0]!)).model).toBe(ONE);

    for (const worker of workers) expect((await ask(worker)).model).toBe(TWO);
    expect(shared.countOf(ONE)).toBe(1);
    // It ends by itself.
    const left = await stand.redis.pTTL(key(ONE, 'forced'));
    expect(left).toBeGreaterThan(800_000);
    expect(left).toBeLessThanOrEqual(900_000);
    await stand.redis.del(key(ONE, 'forced'));
    expect((await ask(workers[1]!)).model).toBe(ONE);
  });

  it('makes the job wait when no other model is left, and is in the time told', async () => {
    await model(ONE);
    await admin().set(first, 'open', false);

    const error: unknown = await ask(chain()).catch((caught: unknown) => caught);

    expect(shared.asked).toEqual([]);
    // No longer than an interactive request may wait.
    expect(error).toMatchObject({ reason: 'models' });
    expect((error as { retryInMs: number }).retryInMs).toBeGreaterThan(500_000);
    const rest = stand.apps[0]!.get(AiModelRest);
    expect(await rest.leftMs()).toBeGreaterThan(800_000);
    // The one that is overloaded is free first.
    await model(TWO);
    await stand.redis.set(key(TWO, 'open'), 'upstream', { PX: 60_000 });
    expect(await rest.leftMs()).toBeLessThanOrEqual(60_000);
    expect(await rest.leftMs()).toBeGreaterThan(50_000);
  });

  it('closed, it forgets the failures, and a late one of an earlier call does not open it', async () => {
    await model(ONE);
    await model(TWO);
    const [slow, quick] = [chain(), chain()];
    shared.script(
      ONE,
      async () => {
        await ask(quick);
        expect(await isOpen(ONE)).toBe(true);
        expect(await admin().set(first, 'closed', false)).toBe('done');
        return upstream429();
      },
      upstream429(),
    );

    await ask(slow);

    expect(await breakerKeys()).toEqual([key(ONE, 'opened')]);
    expect((await ask(quick)).model).toBe(ONE);
  });
});

describe('which models are in the chain', () => {
  it('the env model alone when none is switched on, without a breaker', async () => {
    await model(ONE, { enabled: false });
    shared.script(ENV_MODEL, fails(503));
    const worker = chain();
    await expect(ask(worker)).rejects.toMatchObject({ status: 503 });

    expect((await ask(worker)).model).toBe(ENV_MODEL);
    expect(shared.asked).toEqual([ENV_MODEL, ENV_MODEL]);
    expect(await breakerKeys()).toEqual([]);

    // Nobody else to ask: an upstream's 429 makes the job wait, as it did before the chain.
    shared.script(ENV_MODEL, upstream429());
    await expect(ask(worker)).rejects.toMatchObject({ reason: 'cooldown' });
  });

  it('never a paid one, one without structured outputs or one of another provider', async () => {
    await model('vendor/paid', { isFree: false });
    await model('vendor/text:free', { supportsStructuredOutputs: false });
    await model('vendor/other:free', { provider: 'other' });
    expect((await ask(chain())).model).toBe(ENV_MODEL);

    await model(ONE);
    shared.script(ONE, fails(503));
    await expect(ask(chain())).rejects.toMatchObject({ status: 503 });

    expect(shared.asked).toEqual([ENV_MODEL, ONE]);
  });

  it('follows the admin’s order and switch at once', async () => {
    await model(ONE, { priority: 9 });
    await model(TWO, { priority: 1 });
    const worker = chain();
    expect((await ask(worker)).model).toBe(TWO);

    await stand.prisma.aiModel.updateMany({ where: { modelId: TWO }, data: { enabled: false } });
    expect((await ask(worker)).model).toBe(ONE);
  });
});

describe('a workspace’s own provider', () => {
  it('that answers 503 ends the request; the shared provider gets nothing', async () => {
    await model(ONE);
    await model(TWO);
    const own = new FakeChat(fails(503));
    await own.start();
    cleanups.push(() => own.stop());
    const id = await request();
    const client = provider(own.baseURL, `chat:ws:${randomUUID()}`);
    const ownProvider: OwnProvider = {
      version: 'v1',
      dailyTokenBudget: null,
      chat: (call) => client.chat(call),
    };

    // The last attempt: the first one would put the request back for a retry.
    expect(
      await processor(chain(undefined, undefined, undefined, ownProvider)).process(job(id, 1)),
    ).toBe('ERROR');

    expect(own.asked).toEqual([ENV_MODEL]);
    expect(shared.asked).toEqual([]);
    expect(await breakerKeys()).toEqual([]);
    expect(await statusOf(id)).toBe('ERROR');
  });
});

describe('a cancel', () => {
  it('during the first try asks no second model and blames no model', async () => {
    await model(ONE);
    await model(TWO);
    const controller = new AbortController();
    shared.script(ONE, () => {
      controller.abort();
      return fails(503);
    });

    await expect(ask(chain(), controller.signal)).rejects.toThrow();

    expect(shared.asked).toEqual([ONE]);
    expect(await breakerKeys()).toEqual([]);
  });
});

describe('the text of a request', () => {
  it('is in no log line, error or Redis value, even when the provider repeats it', async () => {
    const lines: unknown[][] = [];
    for (const method of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, method).mockImplementation((...line: unknown[]) => {
        lines.push(line);
      });
    }
    await model(ONE);
    await model(TWO);
    shared.script(ONE, upstream429(PROMPT));
    shared.script(TWO, fails(503, PROMPT));
    const id = await request();

    const error: unknown = await processor(chain())
      .process(job(id))
      .catch((caught: unknown) => caught);

    expect(shared.asked).toEqual([ONE, TWO]);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).stack)).not.toContain(PROMPT);
    expect(JSON.stringify(lines)).toContain(`chain model=${ONE} outcome=upstream_throttled`);
    expect(JSON.stringify(lines)).not.toContain(PROMPT);
    const keys = await stand.redis.keys('ai:*');
    expect(keys.join()).toContain(key(ONE, 'open'));
    const values = await Promise.all(
      // The reservation of a request is a hash.
      keys.map(async (name) =>
        (await stand.redis.type(name)) === 'hash'
          ? stand.redis.hGetAll(name)
          : stand.redis.get(name),
      ),
    );
    expect(JSON.stringify([keys, values])).not.toContain(PROMPT);
  });
});

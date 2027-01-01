// The admin's switch `ai.enabled` (UL-868) on real Postgres, Redis and BullMQ, against a fake
// OpenAI-compatible server. Run with `pnpm test:integration`.
//
// While it is off no text leaves the server: a new request is refused on every instance and leaves
// no row or job, a queued one ends `ai.disabled` without a call, and a run between two models of
// the chain does not ask the second. Nothing is retried. A call that has left cannot be taken back:
// its answer is stored and shown. Settings too old to trust send nothing either, and the request
// waits.
import { ownProvidersStub } from '../../src/modules/ai/ai-own-provider.testing.js';
import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { type Job, type Queue, Worker } from 'bullmq';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from 'vitest';
import { z } from 'zod';
import { AiRequest, HttpErrorResponse } from '@app/contracts';
import type { WorkerEnv } from '../../src/core/config/worker-env.js';
import { AccessService } from '../../src/core/access/access.service.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import type { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { AiCancelBus } from '../../src/modules/ai/ai-cancel.bus.js';
import { AiGenerateProcessor } from '../../src/modules/ai/ai-generate.processor.js';
import { AI_MAX_SLEEP_MS } from '../../src/modules/ai/gate-sleep.js';
import { AiModelBreaker } from '../../src/modules/ai/ai-model-breaker.js';
import { AiModelChain } from '../../src/modules/ai/ai-model-chain.js';
import { AiModelChainRepository } from '../../src/modules/ai/ai-model-chain.repository.js';
import type { AiHandler } from '../../src/modules/ai/ai-handler.js';
import type { AiGenerateJob, AiPriority } from '../../src/modules/ai/ai-priority.js';
import { AiProvider } from '../../src/modules/ai/ai-provider.js';
import { AiRequestsRepository } from '../../src/modules/ai/ai-requests.repository.js';
import { AiScopeAccess } from '../../src/modules/ai/ai-scope-access.js';
import { AiTokenBudget } from '../../src/modules/ai/ai-token-budget.js';
import { noModelRests } from '../../src/modules/ai/ai-model-rest.testing.js';
import { AI_CHAT_GATE_KEY, ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { FAKE_USAGE, FakeChat, fails, says } from '../fixtures/fake-chat.js';
import { exactAiRequest } from './support/ai-request.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { caseTimeout, WAIT } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });

const ONE = 'vendor/one:free';
const TWO = 'vendor/two:free';

const model = new FakeChat(says(JSON.stringify({ text: 'All quiet.' })));
const cleanups: (() => unknown)[] = [];

beforeAll(() => model.start());
afterAll(() => model.stop());

const reloadSettings = () =>
  Promise.all(stand.apps.map((app) => app.get(SettingsService).reload()));

// Registered after useStand, so it runs after the stand's reset has emptied system_settings.
beforeEach(async () => {
  model.reset();
  await reloadSettings();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function switchAi(enabled: boolean): Promise<void> {
  await stand.prisma.systemSetting.upsert({
    where: { key: 'ai.enabled' },
    create: { key: 'ai.enabled', value: enabled },
    update: { value: enabled },
  });
  await reloadSettings();
}

/** A body over a channel the seeded author reads. */
async function body() {
  const slug = `ul868-${randomUUID().slice(0, 8)}`;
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
  return {
    kind: 'CATCHUP',
    scope: { type: 'CHANNEL', workspaceSlug: slug, channelId: channel.id },
    clientRequestId: randomUUID(),
  };
}

async function post(json: object, app = stand.apps[0]!) {
  const response = await fetch(`${await app.getUrl()}/api/ai/requests`, {
    method: 'POST',
    headers: {
      authorization: await authorization(app, DEFAULT_AUTHOR_ID),
      'content-type': 'application/json',
    },
    body: JSON.stringify(json),
  });
  return { status: response.status, body: await response.json() };
}

async function ask(change: object = {}): Promise<string> {
  const { status, body: created } = await post({ ...(await body()), ...change });
  expect(status).toBe(201);
  return AiRequest.parse(created).id;
}

const queue = () => stand.apps[0]!.get<Queue<AiGenerateJob>>(getQueueToken(QUEUES.aiGenerate));
const redisUrl = () => stand.apps[0]!.get(ConfigService).getOrThrow<string>('REDIS_URL');
const stored = (id: string) => stand.prisma.aiRequest.findUniqueOrThrow({ where: { id } });

/** The calls the gate has counted today: a call that was stopped gives its place back. */
async function countedCalls(): Promise<number> {
  const days = (await stand.redis.keys(`ai:gate:${AI_CHAT_GATE_KEY}:d:*`)).filter(
    (key) => !key.endsWith(':bg'),
  );
  const counts = await Promise.all(days.map((key) => stand.redis.get(key)));
  return counts.reduce((sum, count) => sum + Number(count), 0);
}

async function jobCount(): Promise<number> {
  return Object.values(await queue().getJobCounts()).reduce((sum, count) => sum + count, 0);
}

/** The fake server stands in for OpenRouter: the chain is for the catalog's own endpoint only. */
const openRouter = {
  get: () => 'https://openrouter.ai/api/v1',
} as unknown as ConfigService<WorkerEnv, true>;

/** The worker's processor, its only handler asking the model chain. */
function processor(kind: AiHandler['kind'] = 'CATCHUP'): AiGenerateProcessor {
  const app = stand.apps[0]!;
  const prisma = stand.prisma as unknown as PrismaService;
  const rows = new AiRequestsRepository(prisma);
  const bus = new AiCancelBus(app.get(ConfigService));
  const limits = settingsStub({
    'ai.shared_limits': { rpm: 1000, rpd: 1000, backgroundShare: 0.3 },
  });
  // A window no real minute boundary can cross.
  const gate = new ProviderGate(redisUrl(), limits, { windowMs: 10_000_000_000_000 });
  const breaker = new AiModelBreaker(redisUrl(), limits);
  cleanups.push(() => {
    bus.onApplicationShutdown();
    gate.onApplicationShutdown();
    breaker.onApplicationShutdown();
  });
  const chain = new AiModelChain(
    new AiProvider(
      { baseURL: model.baseURL, apiKey: 'int-test-key', defaultModel: 'env-model' },
      gate,
    ),
    new AiModelChainRepository(prisma, openRouter),
    breaker,
    ownProvidersStub(),
  );
  return new AiGenerateProcessor(
    rows,
    new AiScopeAccess(rows, app.get(AccessService)),
    { publish: () => undefined } as unknown as RealtimePublisher,
    bus,
    [
      {
        kind,
        run: async ({ request, signal, deadlineAt, confirmAccess, countIn }) => {
          const { data, ...usage } = await chain.chat({
            workspaceId: request.workspaceId,
            messages: [{ role: 'user', content: 'int-prompt-ul868' }],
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
    gate,
    new MetricsService(),
    app.get(SettingsService),
    app.get(AiTokenBudget),
    noModelRests,
  );
}

/** The processor behind a real BullMQ worker. */
function startWorker(target: AiGenerateProcessor): void {
  const worker = new Worker<AiGenerateJob>(
    QUEUES.aiGenerate,
    (job, token) => target.process(job, token),
    { connection: { url: redisUrl() }, concurrency: 1 },
  );
  cleanups.push(() => worker.close());
}

async function twoModels(): Promise<void> {
  await stand.prisma.aiModel.createMany({
    data: [ONE, TWO].map((modelId, priority) => ({
      provider: 'openrouter',
      modelId,
      displayName: modelId,
      contextLength: 100_000,
      isFree: true,
      supportedParameters: ['structured_outputs'],
      supportsStructuredOutputs: true,
      catalogSyncedAt: new Date(),
      enabled: true,
      priority,
    })),
  });
}

/** The first of two attempts, so a retry would still be possible. */
const firstAttempt = (requestId: string) =>
  ({
    data: { requestId },
    attemptsMade: 0,
    opts: { attempts: 2 },
  }) as unknown as Job<AiGenerateJob>;

describe('a new request', () => {
  it('is refused on every instance while the switch is off, and accepted after', async () => {
    const input = await body();
    await switchAi(false);

    for (const app of stand.apps) {
      const refused = await post(input, app);
      expect(refused.status).toBe(503);
      expect(HttpErrorResponse.parse(refused.body).code).toBe('ai.disabled');
    }
    expect(await stand.prisma.aiRequest.count()).toBe(0);
    expect(await jobCount()).toBe(0);

    await switchAi(true);
    expect((await post(input)).status).toBe(201);
  });

  it('of a stored clientRequestId is answered with the stored one', async () => {
    const input = await body();
    const first = AiRequest.parse((await post(input)).body);
    await switchAi(false);

    const again = await post(input, stand.apps[1]);
    expect(again.status).toBe(201);
    expect(AiRequest.parse(again.body).id).toBe(first.id);
    expect(await stand.prisma.aiRequest.count()).toBe(1);
  });
});

describe('a request already in the queue', () => {
  it(
    'ends ai.disabled in one attempt, without a call to a model',
    async () => {
      const id = await ask();
      await switchAi(false);
      startWorker(processor());

      await expect.poll(async () => (await stored(id)).status, WAIT).toBe('ERROR');

      expect(await stored(id)).toMatchObject({
        errorCode: 'ai.disabled',
        startedAt: null,
        tokensIn: 0,
      });
      await expect
        .poll(async () => (await queue().getJob(id))?.returnvalue as unknown, WAIT)
        .toBe('ERROR');
      expect((await queue().getJob(id))?.attemptsMade).toBe(1);
      expect(await jobCount()).toBe(1);
      expect(model.asked).toEqual([]);
    },
    caseTimeout(2),
  );
});

describe('a request that waits for a pause of the provider', () => {
  it(
    'ends ai.disabled when it wakes after the pause, without a call',
    async () => {
      const id = await ask();
      const gate = new ProviderGate(redisUrl(), settingsStub());
      cleanups.push(() => {
        gate.onApplicationShutdown();
      });
      await gate.cooldown(AI_CHAT_GATE_KEY, 5_000);
      startWorker(processor());
      await expect.poll(async () => (await queue().getJob(id))?.getState(), WAIT).toBe('delayed');

      await switchAi(false);

      // Nothing wakes it early: with the switch on, the model would be asked now.
      await expect.poll(async () => (await stored(id)).status, WAIT).toBe('ERROR');
      expect(await stored(id)).toMatchObject({ errorCode: 'ai.disabled', startedAt: null });
      expect(model.asked).toEqual([]);
    },
    caseTimeout(2),
  );
});

describe('a request that waits for the daily reset', () => {
  it(
    'sleeps in steps that spend nothing, and ends at the first one after the switch',
    async () => {
      const id = await ask({ kind: 'WEEKLY' });
      const gate = new ProviderGate(redisUrl(), settingsStub());
      cleanups.push(() => {
        gate.onApplicationShutdown();
      });
      // Crosses midnight UTC whenever the test runs.
      await gate.cooldown(AI_CHAT_GATE_KEY, 48 * 3_600_000);
      startWorker(processor('WEEKLY'));
      const job = async () => (await queue().getJob(id))!;
      const slept = async (runs: number) => {
        await expect
          .poll(async () => [await (await job()).getState(), (await job()).attemptsStarted], WAIT)
          .toEqual(['delayed', runs]);
        const { attemptsMade, delay, data } = await job();
        expect(attemptsMade).toBe(0);
        expect(delay).toBeGreaterThan(0);
        expect(delay).toBeLessThanOrEqual(AI_MAX_SLEEP_MS);
        expect(data.notBefore).toBeGreaterThan(Date.now() + 47 * 3_600_000);
      };

      await slept(1);
      await (await job()).promote();
      await slept(2);
      expect((await stored(id)).status).toBe('QUEUED');

      await switchAi(false);
      await (await job()).promote();
      await expect.poll(async () => (await stored(id)).status, WAIT).toBe('ERROR');
      expect((await stored(id)).errorCode).toBe('ai.disabled');
      expect(model.asked).toEqual([]);
    },
    caseTimeout(4),
  );
});

describe('settings that get too old while the first model answers', () => {
  it(
    'send nothing to the second: the request goes back to the queue, and runs later',
    async () => {
      await twoModels();
      const id = await ask();
      const settings = stand.apps[0]!.get(SettingsService);
      const reads = vi.spyOn(settings, 'ensureFresh');
      let fresh: MockInstance | undefined;
      cleanups.push(() => {
        fresh?.mockRestore();
        reads.mockRestore();
      });
      model.script(ONE, () => {
        fresh = vi.spyOn(settings, 'isFresh').mockReturnValue(false);
        return fails(503);
      });
      startWorker(processor());

      await expect.poll(async () => (await queue().getJob(id))?.getState(), WAIT).toBe('delayed');

      expect(model.asked).toEqual([ONE]);
      expect(await countedCalls()).toBe(1);
      expect(reads).toHaveBeenCalledTimes(1);
      expect(await stored(id)).toMatchObject({
        status: 'QUEUED',
        startedAt: null,
        errorCode: null,
      });
      expect((await queue().getJob(id))?.attemptsMade).toBe(0);

      fresh?.mockRestore();
      await (await queue().getJob(id))?.promote();
      await expect.poll(async () => (await stored(id)).status, WAIT).toBe('DONE');
    },
    caseTimeout(2),
  );
});

describe('a call that was sent before the switch went off', () => {
  it('is not taken back: its answer is stored and shown, and the next request is refused', async () => {
    await twoModels();
    const id = await ask();
    model.script(ONE, async () => {
      await switchAi(false);
      return says(JSON.stringify({ text: 'Sent before.' }));
    });

    expect(await processor().process(firstAttempt(id))).toBe('DONE');

    expect(model.asked).toEqual([ONE]);
    const app = stand.apps[1]!;
    const shown = await fetch(`${await app.getUrl()}/api/ai/requests/${id}`, {
      headers: { authorization: await authorization(app, DEFAULT_AUTHOR_ID) },
    });
    expect(shown.status).toBe(200);
    expect(exactAiRequest(await shown.json())).toMatchObject({
      status: 'DONE',
      result: { text: 'Sent before.' },
    });
    expect((await post(await body())).status).toBe(503);
  });
});

describe('a switch turned off while the first model answers', () => {
  it.each([
    ['fails', () => fails(503), 0],
    ['answers with something unusable', () => says('Sure! Here it is'), 1],
  ] as const)('that %s keeps the second from being asked', async (_name, reply, paid) => {
    await twoModels();
    const id = await ask();
    model.script(ONE, async () => {
      await switchAi(false);
      return reply();
    });

    expect(await processor().process(firstAttempt(id))).toBe('ERROR');

    expect(model.asked).toEqual([ONE]);
    expect(await countedCalls()).toBe(1);
    expect(await stored(id)).toMatchObject({
      status: 'ERROR',
      errorCode: 'ai.disabled',
      tokensIn: paid * FAKE_USAGE.prompt_tokens,
      tokensOut: paid * FAKE_USAGE.completion_tokens,
    });
  });

  it('is what keeps it: with the switch on the second model answers', async () => {
    await twoModels();
    const id = await ask();
    model.script(ONE, fails(503));

    expect(await processor().process(firstAttempt(id))).toBe('DONE');
    expect(model.asked).toEqual([ONE, TWO]);
  });
});

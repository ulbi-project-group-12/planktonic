// The sweep of AI requests whose job is lost (UL-847) on real Postgres, Redis and BullMQ. Run with
// `pnpm test:integration`.
//
// A QUEUED request whose job vanished from Redis, or that BullMQ failed after two stalls, gets one
// job back and runs once; a request with a live job (delayed by the provider gate, in backoff,
// active) is left alone however old it is; nothing is changed when Redis does not answer.
import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { type Job, type Queue, UnrecoverableError, Worker } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../src/core/access/access.service.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import type { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { AiCancelBus } from '../../src/modules/ai/ai-cancel.bus.js';
import { AiGenerateProcessor } from '../../src/modules/ai/ai-generate.processor.js';
import type { AiGenerateJob } from '../../src/modules/ai/ai-priority.js';
import { AiRequestsRepository } from '../../src/modules/ai/ai-requests.repository.js';
import { AiScopeAccess } from '../../src/modules/ai/ai-scope-access.js';
import { AiTokenBudget } from '../../src/modules/ai/ai-token-budget.js';
import { noModelRests } from '../../src/modules/ai/ai-model-rest.testing.js';
import { ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { AiRequestSweepProcessor } from '../../src/modules/ai/sweep/ai-request-sweep.processor.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { WAIT } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const NOTHING = { requeued: 0, failed_queued: 0, failed_running: 0 };
const MINUTE_MS = 60_000;
/** Past the sweep's grace and the longest run, within the queue limit of an interactive request. */
const OLD_MS = 6 * MINUTE_MS;
const LOCK_TOKEN = 'test-token';

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function queue(): Queue<AiGenerateJob> {
  return stand.apps[0]!.get<Queue<AiGenerateJob>>(getQueueToken(QUEUES.aiGenerate));
}

const key = (suffix: string): string => queue().toKey(suffix);

function repository(): AiRequestsRepository {
  return new AiRequestsRepository(stand.prisma as unknown as PrismaService);
}

/** A sweep as one worker holds it, with what it told the authors. */
function sweeper(rows = repository(), jobs = queue()) {
  const statuses: unknown[] = [];
  const publisher = {
    publish: (_room: string, _event: string, payload: unknown) => statuses.push(payload),
  } as unknown as RealtimePublisher;
  const processor = new AiRequestSweepProcessor(
    rows,
    publisher,
    new MetricsService(),
    jobs,
    {} as Queue,
    stand.apps[0]!.get(AiTokenBudget),
  );
  return { processor, statuses };
}

/** A real BullMQ worker with a stub handler; `ran` lists the requests it generated for. */
function startWorker() {
  const app = stand.apps[0]!;
  const rows = repository();
  const ran: string[] = [];
  const failed: string[] = [];
  const bus = new AiCancelBus(app.get(ConfigService));
  const processor = new AiGenerateProcessor(
    rows,
    new AiScopeAccess(rows, app.get(AccessService)),
    { publish: () => undefined } as unknown as RealtimePublisher,
    bus,
    [
      {
        kind: 'CATCHUP',
        run: ({ request }) => {
          ran.push(request.id);
          return Promise.resolve({
            result: { text: 'All quiet.', sufficient: true, citations: [] },
            model: 'stub-model',
            tokensIn: 1,
            tokensOut: 1,
          });
        },
      },
    ],
    app.get(ProviderGate),
    new MetricsService(),
    app.get(SettingsService),
    app.get(AiTokenBudget),
    noModelRests,
  );
  const worker = new Worker<AiGenerateJob>(
    QUEUES.aiGenerate,
    (job, token) => processor.process(job, token),
    { connection: { url: app.get(ConfigService).getOrThrow<string>('REDIS_URL') } },
  );
  worker.on('error', () => undefined);
  worker.on('failed', (job) => failed.push(job?.id ?? ''));
  const stop = async () => {
    await worker.close();
    bus.onApplicationShutdown();
  };
  cleanups.push(stop);
  return { ran, failed, stop };
}

/** A worker that takes jobs only when the test asks, and never runs them. */
function manualWorker(): Worker<AiGenerateJob> {
  const url = stand.apps[0]!.get(ConfigService).getOrThrow<string>('REDIS_URL');
  const worker = new Worker<AiGenerateJob>(QUEUES.aiGenerate, null, { connection: { url } });
  worker.on('error', () => undefined);
  cleanups.push(() => worker.close());
  return worker;
}

async function take(worker: Worker<AiGenerateJob>, id: string): Promise<Job<AiGenerateJob>> {
  const job = await worker.getNextJob(LOCK_TOKEN, { block: false });
  expect(job.id).toBe(id);
  return job;
}

/** Takes the job and lets BullMQ's own check find it without its lock, as after a worker's death. */
async function stall(worker: Worker<AiGenerateJob>, id: string): Promise<void> {
  await take(worker, id);
  await stand.redis.del(key(`${id}:lock`));
  // The first check marks the active jobs, the second one moves those still without a lock. The
  // key between them only spaces the checks out in time.
  await stand.redis.del(key('stalled-check'));
  await worker.getBackend().moveStalledJobsToWait();
  await stand.redis.del(key('stalled-check'));
  expect(await worker.getBackend().moveStalledJobsToWait()).toEqual([id]);
}

/** The seeded author's workspace with one channel they read; `create` posts a request. */
async function team() {
  const slug = `ul847-${randomUUID().slice(0, 8)}`;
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

  async function post(clientRequestId: string): Promise<string> {
    const { status, body } = await call('POST', '', {
      kind: 'CATCHUP',
      scope: { type: 'CHANNEL', workspaceSlug: slug, channelId: channel.id },
      clientRequestId,
    });
    expect(status).toBe(201);
    return (body as { id: string }).id;
  }

  /** A QUEUED request stored `ageMs` ago, with its job. */
  async function create(ageMs = OLD_MS, clientRequestId: string = randomUUID()): Promise<string> {
    const id = await post(clientRequestId);
    await update(id, { createdAt: new Date(Date.now() - ageMs) });
    return id;
  }

  return { create, post };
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
  return { status: response.status, body: await response.json() };
}

type RowChange = Parameters<typeof stand.prisma.aiRequest.update>[0]['data'];

const update = (id: string, data: RowChange) =>
  stand.prisma.aiRequest.update({ where: { id }, data });

const read = (id: string) => stand.prisma.aiRequest.findUniqueOrThrow({ where: { id } });

const statusOf = async (id: string) => (await read(id)).status;

async function jobCount(): Promise<number> {
  const counts = await queue().getJobCounts();
  return Object.values(counts).reduce((sum, count) => sum + count, 0);
}

/** The job fails as one whose worker died twice, before it touched the row. */
async function failByStalls(id: string): Promise<void> {
  const worker = manualWorker();
  await stall(worker, id);
  await stall(worker, id);
  const { ran, failed, stop } = startWorker();
  await expect.poll(() => failed, WAIT).toEqual([id]);
  await stop();
  expect(ran).toEqual([]);
  expect(await queue().getJobState(id)).toBe('failed');
  expect(await statusOf(id)).toBe('QUEUED');
}

/** The job fails for good before it touched the row, as after two errors of the database. */
async function failJob(id: string): Promise<void> {
  const job = await take(manualWorker(), id);
  await job.moveToFailed(new UnrecoverableError('lost'), LOCK_TOKEN, false);
  expect(await queue().getJobState(id)).toBe('failed');
}

describe('a QUEUED request without a live job', () => {
  it('gets its job back when Redis lost it, and runs once', async () => {
    const id = await (await team()).create();
    await queue().remove(id);
    expect(await jobCount()).toBe(0);

    const { processor } = sweeper();
    expect(await processor.process()).toEqual({ ...NOTHING, requeued: 1 });
    expect(await processor.process()).toEqual(NOTHING);

    expect(await jobCount()).toBe(1);
    expect((await queue().getJob(id))?.opts).toMatchObject({ priority: 1, attempts: 2 });
    const { ran } = startWorker();
    await expect.poll(() => statusOf(id), WAIT).toBe('DONE');
    expect(ran).toEqual([id]);
  });

  it('gets its job back after BullMQ failed it for two stalls, and runs once', async () => {
    const id = await (await team()).create();
    await failByStalls(id);

    expect(await sweeper().processor.process()).toEqual({ ...NOTHING, requeued: 1 });

    expect(await queue().getJobState(id)).toBe('prioritized');
    expect(await jobCount()).toBe(1);
    expect(await queue().getJob(id)).toMatchObject({
      data: { requestId: id },
      progress: 1,
      attemptsMade: 0,
    });
    const { ran } = startWorker();
    await expect.poll(() => statusOf(id), WAIT).toBe('DONE');
    expect(ran).toEqual([id]);
  });

  it('keeps the end of a long wait that its next run stores before the repair is counted', async () => {
    const id = await (await team()).create();
    await failJob(id);
    const notBefore = Date.now() + 60 * MINUTE_MS;
    const jobs = queue();
    const getJob = jobs.getJob.bind(jobs);
    const read = vi.spyOn(jobs, 'getJob').mockImplementationOnce(async (jobId) => {
      const job = (await getJob(jobId))!;
      const retry = job.retry.bind(job);
      job.retry = async (...args) => {
        await retry(...args);
        await (await getJob(jobId))!.updateData({ requestId: id, notBefore });
      };
      return job;
    });
    cleanups.push(() => {
      read.mockRestore();
    });

    expect(await sweeper().processor.process()).toEqual({ ...NOTHING, requeued: 1 });

    expect(await getJob(id)).toMatchObject({ data: { requestId: id, notBefore }, progress: 1 });
  });

  it('ends with an error after two repairs, told once', async () => {
    const id = await (await team()).create();
    const { processor, statuses } = sweeper();
    for (const repairs of [1, 2]) {
      await failJob(id);
      expect(await processor.process()).toEqual({ ...NOTHING, requeued: 1 });
      expect((await queue().getJob(id))?.progress).toBe(repairs);
    }
    await failJob(id);
    expect(statuses).toEqual([]);

    expect(await processor.process()).toEqual({ ...NOTHING, failed_queued: 1 });
    expect(await processor.process()).toEqual(NOTHING);

    expect(await read(id)).toMatchObject({ status: 'ERROR', errorCode: 'ai.generation_failed' });
    expect(statuses).toEqual([
      expect.objectContaining({
        requestId: id,
        status: 'ERROR',
        error: expect.objectContaining({ code: 'ai.generation_failed' }) as unknown,
      }),
    ]);
  });

  it('ends with an error when the data of its job is left in no list of the queue', async () => {
    const id = await (await team()).create();
    await stand.redis.zRem(key('prioritized'), id);

    expect(await sweeper().processor.process()).toEqual({ ...NOTHING, failed_queued: 1 });
    expect(await statusOf(id)).toBe('ERROR');
  });

  it('is queued again past the queue limit, where the generate job ends it', async () => {
    const id = await (await team()).create(11 * MINUTE_MS);
    await queue().remove(id);

    expect(await sweeper().processor.process()).toEqual({ ...NOTHING, requeued: 1 });
    expect(await statusOf(id)).toBe('QUEUED');

    const { ran } = startWorker();
    await expect.poll(() => statusOf(id), WAIT).toBe('ERROR');
    expect((await read(id)).errorCode).toBe('ai.queue_timeout');
    expect(ran).toEqual([]);
  });
});

describe('a request that is not lost', () => {
  it('keeps the job the provider gate delayed, and one in backoff, however old', async () => {
    const { create } = await team();
    const worker = manualWorker();
    const gated = await create(48 * 60 * MINUTE_MS);
    await (await take(worker, gated)).moveToDelayed(Date.now() + 60 * MINUTE_MS, LOCK_TOKEN);
    const backoff = await create(48 * 60 * MINUTE_MS);
    await (await take(worker, backoff)).moveToFailed(new Error('5xx'), LOCK_TOKEN, false);
    const scores = () =>
      Promise.all([gated, backoff].map((id) => stand.redis.zScore(key('delayed'), id)));
    const before = await scores();
    expect(before).toEqual([expect.any(Number), expect.any(Number)]);

    expect(await sweeper().processor.process()).toEqual(NOTHING);

    expect(await scores()).toEqual(before);
    expect(await jobCount()).toBe(2);
    expect(await queue().getJob(gated)).toMatchObject({
      data: { requestId: gated },
      attemptsMade: 0,
    });
    expect(await queue().getJob(backoff)).toMatchObject({
      data: { requestId: backoff },
      attemptsMade: 1,
    });
  });

  it('keeps active jobs, fresh rows and finished requests', async () => {
    const { create } = await team();
    const active = await create();
    await take(manualWorker(), active);
    const fresh = await create(0);
    const started = await create();
    await update(started, { status: 'RUNNING', startedAt: new Date() });
    const finished = [await create(), await create(), await create()];
    for (const [i, status] of (['CANCELLED', 'DONE', 'ERROR'] as const).entries()) {
      await update(finished[i]!, { status });
    }
    for (const id of [fresh, started, ...finished]) await queue().remove(id);

    const { processor, statuses } = sweeper();
    expect(await processor.process()).toEqual(NOTHING);

    expect(statuses).toEqual([]);
    expect(await Promise.all([active, fresh, started, ...finished].map(statusOf))).toEqual([
      'QUEUED',
      'QUEUED',
      'RUNNING',
      'CANCELLED',
      'DONE',
      'ERROR',
    ]);
    expect(await jobCount()).toBe(1);
    expect(await queue().getJobState(active)).toBe('active');
  });

  it('stays cancelled when its author cancels it during the sweep', async () => {
    const id = await (await team()).create();
    await failJob(id);
    const rows = repository();
    const find = rows.find.bind(rows);
    // The cancel lands after the list was read and before the row is read again.
    rows.find = async (requestId) => {
      expect((await call('POST', `/${id}/cancel`)).status).toBe(200);
      return find(requestId);
    };

    expect(await sweeper(rows).processor.process()).toEqual(NOTHING);

    expect(await statusOf(id)).toBe('CANCELLED');
    expect(await jobCount()).toBe(0);
  });
});

describe('at the same moment', () => {
  it('leaves one job and one run for two sweeps', async () => {
    const { create } = await team();
    const vanished = await create();
    await queue().remove(vanished);
    const failed = await create();
    await failJob(failed);

    await Promise.all([sweeper().processor.process(), sweeper().processor.process()]);

    expect(await jobCount()).toBe(2);
    const { ran } = startWorker();
    await expect
      .poll(() => Promise.all([vanished, failed].map(statusOf)), WAIT)
      .toEqual(['DONE', 'DONE']);
    expect(ran.sort()).toEqual([vanished, failed].sort());
  });

  it('leaves one job for a sweep and a repeated POST', async () => {
    const { create, post } = await team();
    const clientRequestId = randomUUID();
    const id = await create(OLD_MS, clientRequestId);
    await failJob(id);

    const [, repeated] = await Promise.all([sweeper().processor.process(), post(clientRequestId)]);

    expect(repeated).toBe(id);
    expect(await jobCount()).toBe(1);
    expect(await queue().getJobState(id)).toBe('prioritized');
  });

  it('does not touch a job that a repeated POST queued and the gate delayed meanwhile', async () => {
    const { create, post } = await team();
    const clientRequestId = randomUUID();
    const id = await create(OLD_MS, clientRequestId);
    await failJob(id);
    const rows = repository();
    const find = rows.find.bind(rows);
    // After the sweep saw the job failed: the retry replaces it and the gate puts it to sleep.
    rows.find = async (requestId) => {
      await post(clientRequestId);
      const job = await take(manualWorker(), id);
      await job.moveToDelayed(Date.now() + 60 * MINUTE_MS, LOCK_TOKEN);
      return find(requestId);
    };

    expect(await sweeper(rows).processor.process()).toEqual(NOTHING);

    expect(await queue().getJobState(id)).toBe('delayed');
    expect(await jobCount()).toBe(1);
  });
});

describe('a RUNNING request', () => {
  it('ends with an error when its job is lost, and a late result is not stored', async () => {
    const id = await (await team()).create();
    await failJob(id);
    await update(id, { status: 'RUNNING', startedAt: new Date(Date.now() - OLD_MS) });
    const { processor, statuses } = sweeper();

    expect(await processor.process()).toEqual({ ...NOTHING, failed_running: 1 });

    const tokens = { model: 'stub-model', tokensIn: 1, tokensOut: 1 };
    expect(await repository().finish(id, { text: 'late' }, tokens)).toBe(false);
    expect(await read(id)).toMatchObject({
      status: 'ERROR',
      errorCode: 'ai.generation_failed',
      result: null,
    });
    expect(statuses).toHaveLength(1);
    expect(await queue().getJobState(id)).toBe('failed');
  });

  it('is left alone when another run claimed it since the sweep looked', async () => {
    const id = await (await team()).create();
    await failJob(id);
    await update(id, { status: 'RUNNING', startedAt: new Date(Date.now() - OLD_MS) });
    const claimedAt = new Date();
    const jobs = {
      getJobState: async (requestId: string) => {
        const state = await queue().getJobState(requestId);
        await update(id, { startedAt: claimedAt });
        return state;
      },
    } as unknown as Queue<AiGenerateJob>;
    const { processor, statuses } = sweeper(repository(), jobs);

    expect(await processor.process()).toEqual(NOTHING);

    expect(await read(id)).toMatchObject({ status: 'RUNNING', startedAt: claimedAt });
    expect(statuses).toEqual([]);
  });

  it('is left alone while its job is active', async () => {
    const id = await (await team()).create();
    await take(manualWorker(), id);
    await update(id, { status: 'RUNNING', startedAt: new Date(Date.now() - OLD_MS) });

    expect(await sweeper().processor.process()).toEqual(NOTHING);
    expect(await statusOf(id)).toBe('RUNNING');
  });
});

it('changes nothing when Redis does not answer', async () => {
  const { create } = await team();
  const queued = await create();
  const running = await create();
  await update(running, { status: 'RUNNING', startedAt: new Date(Date.now() - OLD_MS) });
  const down = {
    getJobState: () => Promise.reject(new Error('redis is away')),
  } as unknown as Queue<AiGenerateJob>;
  const { processor, statuses } = sweeper(repository(), down);

  await expect(processor.process()).rejects.toThrow('redis is away');

  expect(await Promise.all([queued, running].map(statusOf))).toEqual(['QUEUED', 'RUNNING']);
  expect(statuses).toEqual([]);
});

// The AI request pipeline (UL-384) on real Postgres and Redis. Run with `pnpm test:integration`.
//
// The api half goes through HTTP on two instances: a request over a readable scope is stored QUEUED
// and queued as one `ai.generate` job (its id the request id) with a priority; a retry with the
// same clientRequestId adds neither a row nor a job; a scope the author cannot see answers 404 and
// a project they see but cannot read answers 403; only the author reads or cancels a request.
// The worker half runs AiGenerateProcessor on the same database with stub handlers in place of a
// model: a run emits ai:status and ai:delta to the author's room and stores the outcome once,
// whatever happens to the job afterwards.
// UL-385: the per-user request limit is counted in Redis for both instances.
import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { Job, Queue } from 'bullmq';
import { APIError, APIUserAbortError } from 'openai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AiRequest, RateLimitedResponse } from '@app/contracts';
import { AccessService } from '../../src/core/access/access.service.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import type { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { AiCancelBus } from '../../src/modules/ai/ai-cancel.bus.js';
import { AiGenerateProcessor } from '../../src/modules/ai/ai-generate.processor.js';
import type { AiHandler, AiHandlerContext } from '../../src/modules/ai/ai-handler.js';
import type { AiGenerateJob } from '../../src/modules/ai/ai-priority.js';
import { AiRequestsRepository } from '../../src/modules/ai/ai-requests.repository.js';
import { AiScopeAccess } from '../../src/modules/ai/ai-scope-access.js';
import { AiTokenBudget } from '../../src/modules/ai/ai-token-budget.js';
import { noModelRests } from '../../src/modules/ai/ai-model-rest.testing.js';
import { ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { EVENT_TIMEOUT_MS } from './support/events.js';
import { exactAiRequest } from './support/ai-request.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });

async function reloadSettings(): Promise<void> {
  await Promise.all(stand.apps.map((app) => app.get(SettingsService).reload()));
}

// Registered after useStand, so it runs after the stand's reset has emptied system_settings.
beforeEach(reloadSettings);

async function user(name: string): Promise<string> {
  const created = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${name}-${randomUUID().slice(0, 8)}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true },
  });
  return created.id;
}

/**
 * A workspace with project WEB and its PUBLIC channel. The seeded author belongs to both;
 * `outsider` is a workspace member outside the project (cannot read the channel); `admin` is a
 * workspace admin outside the project (sees it, cannot read its content).
 */
async function team() {
  const slug = `ul384-${randomUUID().slice(0, 8)}`;
  const outsider = await user('outsider');
  const admin = await user('admin');
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' as const },
          { userId: outsider, role: 'MEMBER' as const },
          { userId: admin, role: 'ADMIN' as const },
        ],
      },
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' as const } },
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
  return { slug, channelId: channel.id, outsider, admin };
}

/** Makes a workspace member a member of the team's project, so they may read its channel. */
async function joinProject(userId: string): Promise<void> {
  const { id } = await stand.prisma.project.findFirstOrThrow({ select: { id: true } });
  await stand.prisma.projectMember.create({ data: { userId, projectId: id, role: 'MEMBER' } });
}

function body(slug: string, channelId: string) {
  return {
    kind: 'CATCHUP',
    scope: { type: 'CHANNEL', workspaceSlug: slug, channelId },
    clientRequestId: randomUUID(),
  };
}

async function call(
  method: string,
  path: string,
  userId: string,
  json?: unknown,
  app = stand.apps[0]!,
) {
  const response = await fetch(`${await app.getUrl()}/api/ai/requests${path}`, {
    method,
    headers: {
      authorization: await authorization(app, userId),
      ...(json === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

async function create(input: object, userId = DEFAULT_AUTHOR_ID) {
  const response = await call('POST', '', userId, input);
  expect(response.status).toBe(201);
  return AiRequest.parse(response.body);
}

function queue(): Queue {
  return stand.apps[0]!.get<Queue>(getQueueToken(QUEUES.aiGenerate));
}

async function jobCount(): Promise<number> {
  const counts = await queue().getJobCounts();
  return Object.values(counts).reduce((sum, count) => sum + count, 0);
}

describe('POST/GET/cancel /api/ai/requests on the stand (UL-384)', () => {
  it('stores a QUEUED request and queues one prioritized job under its id', async () => {
    const { slug, channelId } = await team();
    const request = await create(body(slug, channelId));

    expect(request).toMatchObject({ kind: 'CATCHUP', status: 'QUEUED', position: null });
    const job = await queue().getJob(request.id);
    expect(job?.data).toEqual({ requestId: request.id });
    expect(job?.opts).toMatchObject({ priority: 1, attempts: 2 });
    expect(await jobCount()).toBe(1);
  });

  it('returns the stored request for a repeated clientRequestId, also two at once', async () => {
    const { slug, channelId } = await team();
    const input = body(slug, channelId);
    const [a, b] = await Promise.all([create(input), create(input)]);
    const c = await create(input);

    expect(new Set([a.id, b.id, c.id]).size).toBe(1);
    expect(await stand.prisma.aiRequest.count()).toBe(1);
    expect(await jobCount()).toBe(1);
  });

  it('queues a stored QUEUED request again when its job was lost, with its own priority', async () => {
    const { slug, channelId } = await team();
    const input = { ...body(slug, channelId), kind: 'WEEKLY' };
    const request = await create(input);
    await queue().obliterate({ force: true });

    // The retry names another kind; the stored request and its priority win.
    expect(await create({ ...input, kind: 'CATCHUP' })).toMatchObject({
      id: request.id,
      kind: 'WEEKLY',
    });
    expect((await queue().getJob(request.id))?.opts).toMatchObject({ priority: 10 });
  });

  it('answers 404 for a channel the author cannot read and 403 for a project they cannot read', async () => {
    const { slug, channelId, outsider, admin } = await team();

    const channel = await call('POST', '', outsider, body(slug, channelId));
    expect(channel.status).toBe(404);
    expect(channel.body).toMatchObject({ code: 'channel.not_found' });

    const project = await call('POST', '', admin, {
      kind: 'PROJECT_SUMMARY',
      scope: { type: 'PROJECT', workspaceSlug: slug, projectKey: 'WEB' },
      clientRequestId: randomUUID(),
    });
    expect(project.status).toBe(403);
    expect(project.body).toMatchObject({ code: 'access.forbidden' });

    const stranger = await user('stranger');
    expect((await call('POST', '', stranger, body(slug, channelId))).status).toBe(404);
    expect(await stand.prisma.aiRequest.count()).toBe(0);
    expect(await jobCount()).toBe(0);
  });

  it('shows a request to its author only', async () => {
    const { slug, channelId, outsider } = await team();
    const request = await create(body(slug, channelId));

    const own = await call('GET', `/${request.id}`, DEFAULT_AUTHOR_ID);
    expect(own.status).toBe(200);
    // QUEUED: reading it also says where it stands.
    expect(AiRequest.parse(own.body)).toMatchObject({
      ...request,
      position: 1,
      etaMs: 60_000,
    });

    const foreign = await call('GET', `/${request.id}`, outsider);
    expect(foreign.status).toBe(404);
    expect(foreign.body).toMatchObject({ code: 'ai.request_not_found' });
    expect((await call('POST', `/${request.id}/cancel`, outsider)).status).toBe(404);
  });

  it('keeps two users who send the same clientRequestId apart', async () => {
    const { slug, channelId, outsider } = await team();
    await joinProject(outsider);
    const input = body(slug, channelId);
    const mine = await create(input);
    const theirs = await create(input, outsider);

    expect(theirs.id).not.toBe(mine.id);
    expect(await stand.prisma.aiRequest.count()).toBe(2);
    expect(await jobCount()).toBe(2);
    // A retry answers each author with their own request.
    expect((await create(input)).id).toBe(mine.id);
    expect((await create(input, outsider)).id).toBe(theirs.id);
    expect((await call('GET', `/${theirs.id}`, DEFAULT_AUTHOR_ID)).status).toBe(404);
    expect((await call('GET', `/${mine.id}`, outsider)).status).toBe(404);
  });

  it('cancels a QUEUED request once and removes its job', async () => {
    const { slug, channelId } = await team();
    const request = await create(body(slug, channelId));

    const cancelled = await call('POST', `/${request.id}/cancel`, DEFAULT_AUTHOR_ID);
    expect(cancelled.status).toBe(200);
    expect(AiRequest.parse(cancelled.body)).toMatchObject({ status: 'CANCELLED' });
    expect(await queue().getJob(request.id)).toBeUndefined();

    const again = await call('POST', `/${request.id}/cancel`, DEFAULT_AUTHOR_ID);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'ai.request_already_finished' });
  });
});

/** `count` new requests of the seeded author, alternating between the two instances. */
async function ask(slug: string, channelId: string, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    const response = await call(
      'POST',
      '',
      DEFAULT_AUTHOR_ID,
      body(slug, channelId),
      stand.apps[i % 2],
    );
    expect(response.status).toBe(201);
  }
}

describe('per-user limit of POST /api/ai/requests (UL-385)', () => {
  it('refuses the 11th request in 10 minutes, counted across both instances', async () => {
    const { slug, channelId, outsider } = await team();
    const first = body(slug, channelId);
    const stored = await create(first);
    await ask(slug, channelId, 9);

    const refused = await call('POST', '', DEFAULT_AUTHOR_ID, body(slug, channelId), stand.apps[1]);
    expect(refused.status).toBe(429);
    const { code, retryAfterMs } = RateLimitedResponse.parse(refused.body);
    expect(code).toBe('request.rate_limited');
    expect(retryAfterMs).toBeLessThanOrEqual(10 * 60_000);
    expect(refused.headers.get('retry-after')).toBe(String(Math.ceil(retryAfterMs / 1000)));
    expect(await stand.prisma.aiRequest.count()).toBe(10);
    expect(await jobCount()).toBe(10);

    // A retry of a stored request asks nothing new.
    expect((await create(first)).id).toBe(stored.id);
    // A refused scope is still answered as such, and the limit is per user.
    expect((await call('POST', '', outsider, body(slug, channelId))).status).toBe(404);
    await joinProject(outsider);
    await create(body(slug, channelId), outsider);
  });

  it('applies the numbers of the system setting', async () => {
    const { slug, channelId } = await team();
    await stand.prisma.systemSetting.create({
      data: { key: 'rate_limits.ai_request', value: [{ limit: 2, windowMs: 60_000 }] },
    });
    await reloadSettings();
    await ask(slug, channelId, 2);

    const refused = await call('POST', '', DEFAULT_AUTHOR_ID, body(slug, channelId));
    expect(refused.status).toBe(429);
    expect(RateLimitedResponse.parse(refused.body).retryAfterMs).toBeLessThanOrEqual(60_000);
  });
});

interface Emitted {
  room: string;
  event: string;
  payload: unknown;
}

const buses: AiCancelBus[] = [];

afterEach(() => {
  for (const bus of buses.splice(0)) bus.onApplicationShutdown();
});

/** The worker's processor on the stand's database, with `handler` as the only scenario. */
function worker(handler: Partial<AiHandler> & Pick<AiHandler, 'run'>) {
  const app = stand.apps[0]!;
  const repository = new AiRequestsRepository(stand.prisma as unknown as PrismaService);
  const emitted: Emitted[] = [];
  const publisher = {
    publish: (room: string, event: string, payload: unknown) => {
      emitted.push({ room, event, payload });
    },
  } as unknown as RealtimePublisher;
  const bus = new AiCancelBus(app.get(ConfigService));
  buses.push(bus);
  const processor = new AiGenerateProcessor(
    repository,
    new AiScopeAccess(repository, app.get(AccessService)),
    publisher,
    bus,
    [{ kind: 'CATCHUP', ...handler }],
    app.get(ProviderGate),
    new MetricsService(),
    app.get(SettingsService),
    app.get(AiTokenBudget),
    noModelRests,
  );
  return { processor, emitted };
}

function job(requestId: string, attemptsMade = 0): Job<AiGenerateJob> {
  return {
    data: { requestId },
    attemptsMade,
    opts: { attempts: 2 },
  } as unknown as Job<AiGenerateJob>;
}

/** Rejects naming what did not happen when `promise` takes longer than EVENT_TIMEOUT_MS. */
async function withDeadline<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`timed out waiting for ${what}`));
    }, EVENT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const ANSWER = { text: 'All quiet [1].', sufficient: true, citations: [] };

function answering(context: AiHandlerContext) {
  context.emitDelta('All quiet ');
  context.emitDelta('[1].');
  return Promise.resolve({ result: ANSWER, model: 'stub-model', tokensIn: 120, tokensOut: 30 });
}

describe('AiGenerateProcessor on the stand (UL-384)', () => {
  it('runs a request once: RUNNING, the deltas and DONE to the author, the tokens stored', async () => {
    const { slug, channelId } = await team();
    const request = await create(body(slug, channelId));
    let calls = 0;
    const { processor, emitted } = worker({
      run: (context) => {
        calls += 1;
        return answering(context);
      },
    });

    expect(await processor.process(job(request.id))).toBe('DONE');
    // A repeated job (a retry, a second worker) finds the row DONE and calls nothing.
    expect(await processor.process(job(request.id, 1))).toBe('SKIPPED');
    expect(calls).toBe(1);

    const room = `user:${DEFAULT_AUTHOR_ID}`;
    expect(emitted.every((e) => e.room === room)).toBe(true);
    expect(emitted.map((e) => e.event)).toEqual(['ai:status', 'ai:delta', 'ai:delta', 'ai:status']);
    expect(emitted[0]!.payload).toMatchObject({ requestId: request.id, status: 'RUNNING' });
    expect(emitted.at(-1)!.payload).toMatchObject({ requestId: request.id, status: 'DONE' });
    const text = emitted
      .filter((e) => e.event === 'ai:delta')
      .map((e) => (e.payload as { text: string }).text)
      .join('');
    expect(text).toBe('All quiet [1].');

    const row = await stand.prisma.aiRequest.findUniqueOrThrow({ where: { id: request.id } });
    expect(row).toMatchObject({
      status: 'DONE',
      tokensIn: 120,
      tokensOut: 30,
      model: 'stub-model',
    });
    const read = exactAiRequest((await call('GET', `/${request.id}`, DEFAULT_AUTHOR_ID)).body);
    expect(read).toMatchObject({ status: 'DONE', result: ANSWER, error: null });
  });

  it('does not generate again when a job finds its request RUNNING after a crash', async () => {
    const { slug, channelId } = await team();
    const request = await create(body(slug, channelId));
    await stand.prisma.aiRequest.update({ where: { id: request.id }, data: { status: 'RUNNING' } });
    let calls = 0;
    const { processor, emitted } = worker({
      run: (context) => {
        calls += 1;
        return answering(context);
      },
    });

    expect(await processor.process(job(request.id, 1))).toBe('SKIPPED');
    expect(calls).toBe(0);
    expect(emitted.at(-1)!.payload).toMatchObject({
      status: 'ERROR',
      error: { code: 'ai.generation_failed' },
    });
  });

  it('sends nothing when a second delivery ended the request of a run still alive (UL-847)', async () => {
    const { slug, channelId } = await team();
    const request = await create(body(slug, channelId));
    const steps: string[] = [];
    const { processor, emitted } = worker({
      run: async (context) => {
        // The row is this run's: the stored start is exactly the claimed one.
        await context.confirmAccess();
        steps.push('confirmed');
        // BullMQ gives the job to another worker after its lock was lost.
        expect(await processor.process(job(request.id))).toBe('SKIPPED');
        await context.confirmAccess();
        steps.push('sent');
        return answering(context);
      },
    });

    expect(await processor.process(job(request.id))).toBe('SKIPPED');

    expect(steps).toEqual(['confirmed']);
    const row = await stand.prisma.aiRequest.findUniqueOrThrow({ where: { id: request.id } });
    expect(row).toMatchObject({ status: 'ERROR', errorCode: 'ai.generation_failed', result: null });
    expect(emitted.map((e) => (e.payload as { status: string }).status)).toEqual([
      'RUNNING',
      'ERROR',
    ]);
  });

  it('keeps the tokens of an answer that came after its request ended with an error (UL-847)', async () => {
    const { slug, channelId } = await team();
    const request = await create(body(slug, channelId));
    const { processor } = worker({
      run: async (context) => {
        await processor.process(job(request.id));
        return answering(context);
      },
    });

    await processor.process(job(request.id));

    const row = await stand.prisma.aiRequest.findUniqueOrThrow({ where: { id: request.id } });
    expect(row).toMatchObject({
      status: 'ERROR',
      errorCode: 'ai.generation_failed',
      result: null,
      model: 'stub-model',
      tokensIn: 120,
      tokensOut: 30,
    });
  });

  it('does not take a request that runs again elsewhere for its own (UL-847)', async () => {
    const { slug, channelId } = await team();
    const { id } = await create(body(slug, channelId));
    const repository = new AiRequestsRepository(stand.prisma as unknown as PrismaService);
    const [first, second] = [new Date(Date.now() - 1_000), new Date()];
    expect(await repository.claim(id, first)).toBe(true);
    expect(await repository.isRunning(id, first)).toBe(true);
    await repository.putBack(id, null, { model: null, tokensIn: 0, tokensOut: 0 });
    expect(await repository.isRunning(id, first)).toBe(false);
    expect(await repository.claim(id, second)).toBe(true);

    expect(await repository.isRunning(id, first)).toBe(false);
    expect(await repository.isRunning(id, second)).toBe(true);
  });

  it('stores ERROR with the contract text, not the provider message, on a provider error', async () => {
    const { slug, channelId } = await team();
    const request = await create(body(slug, channelId));
    const { processor } = worker({
      run: () =>
        Promise.reject(
          APIError.generate(401, { error: {} }, 'secret provider detail', new Headers()),
        ),
    });

    expect(await processor.process(job(request.id))).toBe('ERROR');
    const read = await call('GET', `/${request.id}`, DEFAULT_AUTHOR_ID);
    expect(AiRequest.parse(read.body)).toMatchObject({
      status: 'ERROR',
      error: {
        code: 'ai.provider_unauthorized',
        message: 'The AI provider rejected the access key',
      },
    });
    expect(JSON.stringify(read.body)).not.toContain('secret provider detail');
  });

  it('retries a 5xx once through the queue: QUEUED again, then DONE on the second attempt', async () => {
    const { slug, channelId } = await team();
    const request = await create(body(slug, channelId));
    let calls = 0;
    const { processor } = worker({
      run: (context) => {
        calls += 1;
        return calls === 1
          ? Promise.reject(APIError.generate(502, { error: {} }, 'bad gateway', new Headers()))
          : answering(context);
      },
    });

    await expect(processor.process(job(request.id, 0))).rejects.toThrow(/retrying/);
    expect(
      await stand.prisma.aiRequest.findUniqueOrThrow({ where: { id: request.id } }),
    ).toMatchObject({ status: 'QUEUED' });
    expect(await processor.process(job(request.id, 1))).toBe('DONE');
    expect(calls).toBe(2);
  });

  it('refuses to run when the author lost access while the job waited', async () => {
    const { slug, channelId } = await team();
    const request = await create(body(slug, channelId));
    await stand.prisma.projectMember.deleteMany({ where: { userId: DEFAULT_AUTHOR_ID } });
    let calls = 0;
    const { processor } = worker({
      run: (context) => {
        calls += 1;
        return answering(context);
      },
    });

    expect(await processor.process(job(request.id))).toBe('ERROR');
    expect(calls).toBe(0);
  });

  it('aborts a RUNNING request its author cancels and stores no result', async () => {
    const { slug, channelId } = await team();
    const request = await create(body(slug, channelId));
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    // Ends the handler if the cancel never arrives, so no run outlives the test.
    let release!: () => void;
    const { processor } = worker({
      run: ({ signal }) => {
        started();
        return new Promise((_resolve, reject) => {
          release = () => {
            reject(new Error('test cleanup'));
          };
          signal.addEventListener('abort', () => {
            reject(new APIUserAbortError());
          });
        });
      },
    });
    await processor.onApplicationBootstrap();

    const outcome = processor.process(job(request.id));
    try {
      await withDeadline(running, 'the handler to start');
      const cancelled = await call('POST', `/${request.id}/cancel`, DEFAULT_AUTHOR_ID);
      expect(cancelled.status).toBe(200);

      expect(await withDeadline(outcome, 'the run to abort')).toBe('CANCELLED');
      const row = await stand.prisma.aiRequest.findUniqueOrThrow({ where: { id: request.id } });
      expect(row).toMatchObject({ status: 'CANCELLED', result: null });
    } finally {
      release();
      await outcome.catch(() => undefined);
    }
  });
});

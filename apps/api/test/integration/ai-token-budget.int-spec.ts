// The daily token budgets of a user and a workspace (UL-386) on real Redis and Postgres.
//
// The scripts first, on two instances of AiTokenBudget as two replicas have them; then the whole
// path: POST on two api instances, the worker's processor with stub handlers, cancel and the sweep's
// share of it. Counters are read straight from Redis.
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import { APIConnectionTimeoutError, APIError } from 'openai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AiRequest, AiTokenBudgetExhaustedResponse, RateLimitedResponse } from '@app/contracts';
import { AccessService } from '../../src/core/access/access.service.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import type { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { AiCancelBus } from '../../src/modules/ai/ai-cancel.bus.js';
import { AiGenerateProcessor } from '../../src/modules/ai/ai-generate.processor.js';
import type { AiHandler, AiHandlerOutput } from '../../src/modules/ai/ai-handler.js';
import type { AiGenerateJob } from '../../src/modules/ai/ai-priority.js';
import { AiRequestsRepository } from '../../src/modules/ai/ai-requests.repository.js';
import { AiScopeAccess } from '../../src/modules/ai/ai-scope-access.js';
import { AiTokenBudget, reserveTokensOf } from '../../src/modules/ai/ai-token-budget.js';
import { ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });

const DAY_MS = 24 * 60 * 60_000;
const NO_LIMITS = { perUserPerDay: null, perWorkspacePerDay: null };

const reloadSettings = () =>
  Promise.all(stand.apps.map((app) => app.get(SettingsService).reload()));

// Registered after useStand, so it runs after the stand's reset has emptied system_settings.
beforeEach(reloadSettings);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Redis' own day: the counters are named by it. */
async function today(): Promise<number> {
  const [seconds] = await stand.redis.time();
  return Math.floor((Number(seconds) * 1000) / DAY_MS);
}

async function counted(kind: 'u' | 'w', id: string): Promise<number | null> {
  const value = await stand.redis.get(`ai:budget:${kind}:${id}:${String(await today())}`);
  return value === null ? null : Number(value);
}

function budget(): AiTokenBudget {
  const created = new AiTokenBudget(
    stand.apps[0]!.get(ConfigService).getOrThrow<string>('REDIS_URL'),
  );
  cleanups.push(() => {
    created.onApplicationShutdown();
  });
  return created;
}

describe('the scripts of AiTokenBudget', () => {
  const reservation = (overrides: { id?: string; userId?: string; tokens?: number } = {}) => ({
    id: randomUUID(),
    userId: 'u',
    workspaceId: 'w',
    tokens: 100,
    ...overrides,
  });

  it('lets one of two replicas take the last of the budget, however often they race', async () => {
    const replicas = [budget(), budget()] as const;
    for (let round = 0; round < 20; round += 1) {
      const userId = `u-${String(round)}`;
      const limits = { perUserPerDay: 199, perWorkspacePerDay: null };
      const decisions = await Promise.all(
        replicas.map((replica) => replica.reserve(reservation({ userId }), limits)),
      );
      expect(decisions.filter(({ allowed }) => allowed)).toHaveLength(1);
      expect(await counted('u', userId)).toBe(100);
    }
  });

  it('allows exactly the limit, and a refusal moves neither counter', async () => {
    const one = budget();
    const limits = { perUserPerDay: 200, perWorkspacePerDay: 250 };
    await one.reserve(reservation(), limits);
    expect(await one.reserve(reservation(), limits)).toEqual({ allowed: true });

    const own = await one.reserve(reservation({ tokens: 1 }), limits);
    expect(own).toMatchObject({ allowed: false, spent: 'USER' });
    const shared = await one.reserve(reservation({ userId: 'other' }), limits);
    expect(shared).toMatchObject({ allowed: false, spent: 'WORKSPACE' });

    expect(await counted('u', 'u')).toBe(200);
    expect(await counted('w', 'w')).toBe(200);
    expect(await counted('u', 'other')).toBeNull();
  });

  it('says when the day ends: the next midnight UTC', async () => {
    const decision = await budget().reserve(reservation(), { ...NO_LIMITS, perUserPerDay: 0 });
    if (decision.allowed) throw new Error('a budget of 0 let a request through');
    expect(decision.resetAt).toBe(((await today()) + 1) * DAY_MS);
    expect(decision.retryAfterMs).toBeGreaterThan(0);
    expect(decision.retryAfterMs).toBeLessThanOrEqual(DAY_MS);
  });

  it('counts without a ceiling, so that one set later sees the day', async () => {
    const one = budget();
    await one.reserve(reservation({ tokens: 5_000 }), NO_LIMITS);
    expect(await counted('u', 'u')).toBe(5_000);
    expect(await one.reserve(reservation(), { ...NO_LIMITS, perUserPerDay: 5_000 })).toMatchObject({
      allowed: false,
    });
  });

  it('reserves once for one id', async () => {
    const one = budget();
    const same = reservation();
    await one.reserve(same, NO_LIMITS);
    await one.reserve(same, NO_LIMITS);
    expect(await counted('u', 'u')).toBe(100);
  });

  it('settles once, up or down, in both counters', async () => {
    const one = budget();
    const [less, more] = [reservation(), reservation()];
    await one.reserve(less, NO_LIMITS);
    await one.reserve(more, NO_LIMITS);

    await Promise.all([one.settle(less.id, 30), budget().settle(less.id, 30)]);
    expect(await counted('u', 'u')).toBe(130);
    await one.settle(more.id, 170);
    expect(await counted('u', 'u')).toBe(200);
    expect(await counted('w', 'w')).toBe(200);
  });

  it('charges a kept reservation in full, or more when more was spent', async () => {
    const one = budget();
    const [unknown, more] = [reservation(), reservation()];
    for (const { id, ...rest } of [unknown, more]) {
      await one.reserve({ id, ...rest }, NO_LIMITS);
      await one.keep(id);
    }
    await one.settle(unknown.id, 0);
    expect(await counted('u', 'u')).toBe(200);
    await one.settle(more.id, 150);
    expect(await counted('u', 'u')).toBe(250);
  });

  it('settles in the day of the reservation, not in the current one', async () => {
    const one = budget();
    const { id } = reservation();
    const yesterday = String((await today()) - 1);
    const [user, workspace] = [`ai:budget:u:u:${yesterday}`, `ai:budget:w:w:${yesterday}`];
    await stand.redis.set(user, '100', { expiration: { type: 'PX', value: 60_000 } });
    await stand.redis.set(workspace, '500', { expiration: { type: 'PX', value: 60_000 } });
    await stand.redis.hSet(`ai:budget:r:${id}`, { tokens: '100', user, workspace });

    await one.settle(id, 10);

    expect(await stand.redis.get(user)).toBe('10');
    expect(await stand.redis.get(workspace)).toBe('410');
    expect(await stand.redis.pTTL(user)).toBeGreaterThan(0);
    expect(await counted('u', 'u')).toBeNull();
  });

  it('makes no key again after its day, and lets every key end', async () => {
    const one = budget();
    const held = reservation();
    await one.reserve(held, NO_LIMITS);
    const names = [
      `ai:budget:r:${held.id}`,
      `ai:budget:u:u:${String(await today())}`,
      `ai:budget:w:w:${String(await today())}`,
    ];
    for (const name of names) {
      const ttl = await stand.redis.pTTL(name);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(DAY_MS + 60 * 60_000);
    }

    await stand.redis.del(names[1]!);
    await one.settle(held.id, 500);
    expect(await stand.redis.exists(names[1]!)).toBe(0);
    expect(await counted('w', 'w')).toBe(500);

    await one.keep('never-reserved');
    await one.settle('never-reserved', 500);
    expect(await stand.redis.exists('ai:budget:r:never-reserved')).toBe(0);
    expect(await counted('w', 'w')).toBe(500);
  });
});

/** The seeded author and a colleague, both in the project of one public channel. */
async function team() {
  const slug = `ul386-${randomUUID().slice(0, 8)}`;
  const colleague = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'colleague',
      email: `colleague-${randomUUID().slice(0, 8)}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true },
  });
  const members = [DEFAULT_AUTHOR_ID, colleague.id].map((userId) => ({
    userId,
    role: 'MEMBER' as const,
  }));
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: members },
      projects: { create: { key: 'WEB', name: 'Website', members: { create: members } } },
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
  const body = () => ({
    kind: 'CATCHUP',
    scope: { type: 'CHANNEL', workspaceSlug: slug, channelId: channel.id },
    clientRequestId: randomUUID(),
  });
  return { workspaceId: workspace.id, colleague: colleague.id, body };
}

const RESERVE = reserveTokensOf('CATCHUP');

async function limit(perUserPerDay: number | null, perWorkspacePerDay: number | null) {
  await stand.prisma.systemSetting.create({
    data: { key: 'ai.token_budgets', value: { perUserPerDay, perWorkspacePerDay } },
  });
  await reloadSettings();
}

async function post(path: string, json?: object, userId = DEFAULT_AUTHOR_ID, app = stand.apps[0]!) {
  const response = await fetch(`${await app.getUrl()}/api/ai/requests${path}`, {
    method: 'POST',
    headers: {
      authorization: await authorization(app, userId),
      ...(json === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

async function create(json: object, userId = DEFAULT_AUTHOR_ID): Promise<string> {
  const { status, body } = await post('', json, userId);
  expect(status).toBe(201);
  return AiRequest.parse(body).id;
}

describe('POST /api/ai/requests over a budget', () => {
  it('refuses at the budget of the user, stores nothing and names the reset', async () => {
    const { body, colleague, workspaceId } = await team();
    await limit(RESERVE + 1, null);
    const first = body();
    const id = await create(first);

    const refused = await post('', body(), DEFAULT_AUTHOR_ID, stand.apps[1]);
    expect(refused.status).toBe(429);
    const parsed = AiTokenBudgetExhaustedResponse.parse(refused.body);
    expect(parsed.code).toBe('ai.token_budget_exhausted');
    expect(Date.parse(parsed.resetAt)).toBe(((await today()) + 1) * DAY_MS);
    expect(refused.headers.get('retry-after')).toBe(String(Math.ceil(parsed.retryAfterMs / 1000)));
    expect(await stand.prisma.aiRequest.count()).toBe(1);

    // The stored request is still answered, and a colleague has a budget of their own.
    expect(await create(first)).toBe(id);
    await create(body(), colleague);
    expect(await counted('u', DEFAULT_AUTHOR_ID)).toBe(RESERVE);
    expect(await counted('w', workspaceId)).toBe(2 * RESERVE);
  });

  it('refuses a colleague at the budget of the workspace without charging them', async () => {
    const { body, colleague } = await team();
    await limit(null, RESERVE);
    await create(body());

    const refused = await post('', body(), colleague);
    expect(AiTokenBudgetExhaustedResponse.parse(refused.body).code).toBe(
      'ai.workspace_token_budget_exhausted',
    );
    expect(await counted('u', colleague)).toBeNull();
  });

  it('lets one of two requests at the edge through on two replicas', async () => {
    const { body } = await team();
    await limit(2 * RESERVE - 1, null);

    const answers = await Promise.all(
      stand.apps.map((app) => post('', body(), DEFAULT_AUTHOR_ID, app)),
    );

    expect(answers.map(({ status }) => status).sort()).toEqual([201, 429]);
    expect(await stand.prisma.aiRequest.count()).toBe(1);
  });

  it('reserves once for one request sent twice at the same time', async () => {
    const { body } = await team();
    const same = body();
    const [a, b] = await Promise.all(
      stand.apps.map((app) => post('', same, DEFAULT_AUTHOR_ID, app)),
    );
    expect(AiRequest.parse(a!.body).id).toBe(AiRequest.parse(b!.body).id);
    expect(await counted('u', DEFAULT_AUTHOR_ID)).toBe(RESERVE);
  });

  it('gives back what a request over the per-user limit reserved', async () => {
    const { body } = await team();
    await stand.prisma.systemSetting.create({
      data: { key: 'rate_limits.ai_request', value: [{ limit: 1, windowMs: 60_000 }] },
    });
    await reloadSettings();
    await create(body());

    RateLimitedResponse.parse((await post('', body())).body);

    expect(await counted('u', DEFAULT_AUTHOR_ID)).toBe(RESERVE);
  });
});

/** The worker's processor on the stand's database, with `run` as the only scenario. */
function worker(run: AiHandler['run']) {
  const app = stand.apps[0]!;
  const rows = new AiRequestsRepository(stand.prisma as unknown as PrismaService);
  const bus = new AiCancelBus(app.get(ConfigService));
  cleanups.push(() => {
    bus.onApplicationShutdown();
  });
  return new AiGenerateProcessor(
    rows,
    new AiScopeAccess(rows, app.get(AccessService)),
    { publish: () => undefined } as unknown as RealtimePublisher,
    bus,
    [{ kind: 'CATCHUP', run }],
    app.get(ProviderGate),
    new MetricsService(),
    app.get(SettingsService),
    app.get(AiTokenBudget),
  );
}

const job = (requestId: string, attemptsMade = 0) =>
  ({
    data: { requestId },
    attemptsMade,
    opts: { attempts: 2 },
  }) as unknown as Job<AiGenerateJob>;

const answer = (tokensIn: number, tokensOut: number): AiHandlerOutput => ({
  result: { text: 'All quiet.', sufficient: true, citations: [] },
  model: 'stub-model',
  tokensIn,
  tokensOut,
});

describe('what a request is charged when it ends', () => {
  const spent = () => counted('u', DEFAULT_AUTHOR_ID);

  it.each([
    ['the tokens of its answer', () => Promise.resolve(answer(120, 30)), 'DONE', 150],
    [
      'its reservation when the provider counts nothing',
      () => Promise.resolve(answer(0, 0)),
      'DONE',
      RESERVE,
    ],
    [
      'nothing when the provider refused',
      () => Promise.reject(APIError.generate(401, { error: {} }, undefined, new Headers())),
      'ERROR',
      0,
    ],
  ] as const)('%s', async (_name, run, status, tokens) => {
    const { body, workspaceId } = await team();
    const id = await create(body());

    expect(await worker(run).process(job(id))).toBe(status);

    expect(await spent()).toBe(tokens);
    expect(await counted('w', workspaceId)).toBe(tokens);
    expect(await stand.redis.exists(`ai:budget:r:${id}`)).toBe(0);
  });

  it('both attempts, and at least the reservation after one that timed out', async () => {
    const { body } = await team();
    const id = await create(body());
    let attempt = 0;
    const processor = worker(() => {
      attempt += 1;
      return attempt === 1
        ? Promise.reject(new APIConnectionTimeoutError())
        : Promise.resolve(answer(120, 30));
    });

    await expect(processor.process(job(id, 0))).rejects.toThrow(/retrying/);
    expect(await spent()).toBe(RESERVE);
    expect(await processor.process(job(id, 1))).toBe('DONE');
    expect(await spent()).toBe(RESERVE);
  });

  it('nothing for a request cancelled in the queue', async () => {
    const { body } = await team();
    await limit(RESERVE, null);
    const id = await create(body());
    expect((await post('', body())).status).toBe(429);

    expect((await post(`/${id}/cancel`)).status).toBe(200);

    expect(await spent()).toBe(0);
    await create(body());
  });

  it('the tokens of an answer that came after the cancel, once', async () => {
    const { body } = await team();
    const id = await create(body());
    const processor = worker(async () => {
      expect((await post(`/${id}/cancel`)).status).toBe(200);
      return answer(120, 30);
    });

    expect(await processor.process(job(id))).toBe('CANCELLED');
    expect(await spent()).toBe(150);
  });

  it('nothing for a request that waited past its time in the queue', async () => {
    const { body } = await team();
    const id = await create(body());
    await stand.prisma.aiRequest.update({
      where: { id },
      data: { createdAt: new Date(Date.now() - 60 * 60_000) },
    });

    expect(await worker(() => Promise.resolve(answer(1, 1))).process(job(id))).toBe('ERROR');
    expect(await spent()).toBe(0);
  });
});

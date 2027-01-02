// The models of the shared AI provider in the hands of a platform admin (UL-951), on real Postgres,
// Redis and BullMQ with two api instances. Run with `pnpm test:integration`.
//
// Nobody else gets in, the chain follows each change, two admins or the catalog sync never undo each
// other unnoticed, and nothing changes without its journal record. What the chain does with a breaker
// an admin set: ai-model-chain.int-spec.ts.
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { type Queue, Worker } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdminAiModel } from '@app/contracts';
import { AuditRepository } from '../../src/core/audit/audit.repository.js';
import { AuditService } from '../../src/core/audit/audit.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { PlatformRole } from '../../src/generated/prisma/client.js';
import { AiModelBreaker } from '../../src/modules/ai/ai-model-breaker.js';
import { AiModelChainRepository } from '../../src/modules/ai/ai-model-chain.repository.js';
import { AiCatalogRepository } from '../../src/modules/ai/catalog/ai-catalog.repository.js';
import { readCatalog } from '../../src/modules/ai/catalog/ai-catalog.schema.js';
import { catalogBody, catalogItem } from '../fixtures/fake-model-catalog.js';
import { authorization, openAdminMode } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, WAIT, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });

const reason = 'answers are slow';
const MODELS = '/admin/ai/models';
const ONE = 'vendor/one:free';
const TWO = 'vendor/two:free';
const THREE = 'vendor/three:free';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

interface Answer {
  status: number;
  body: { code?: string; message?: string; queued?: boolean; models?: AdminAiModel[] };
}

async function call(
  method: string,
  path: string,
  header: string | null,
  body?: unknown,
  app: INestApplication = stand.apps[0]!,
): Promise<Answer> {
  const response = await fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: {
      ...(header ? { authorization: header } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Answer['body'] };
}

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

/** A platform admin in Admin Mode. */
async function admin() {
  const platformRole = PlatformRole.PLATFORM_ADMIN;
  const id = await createUser({ totpEnabledAt: new Date(), platformRole });
  const header = await authorization(stand.apps[0]!, id);
  const sessionId = await openAdminMode(stand.prisma, header);
  return { id, header, sessionId };
}

/** A model of the catalog, switched on unless told otherwise. */
async function model(modelId: string, change: object = {}): Promise<string> {
  const { id } = await stand.prisma.aiModel.create({
    data: {
      ...{ provider: 'openrouter', modelId, displayName: modelId, contextLength: 100_000 },
      ...{ isFree: true, supportedParameters: [], supportsStructuredOutputs: true },
      ...{ catalogSyncedAt: new Date(Date.now() - 60_000), enabled: true },
      ...change,
    },
    select: { id: true },
  });
  return id;
}

const stored = (id: string) => stand.prisma.aiModel.findUniqueOrThrow({ where: { id } });
const chain = async () => {
  const models = await stand.apps[1]!.get(AiModelChainRepository).switchedOn();
  return models.map(({ modelId }) => modelId);
};
/** The records of this ticket, oldest first. */
const journal = () =>
  stand.prisma.auditLog.findMany({
    where: { action: { startsWith: 'ai_' } },
    orderBy: { id: 'asc' },
  });
const queue = () => stand.apps[0]!.get<Queue>(getQueueToken(QUEUES.aiCatalogSync));
const breakerKeys = () => stand.redis.keys('ai:breaker:*');

const sync = (...items: unknown[]) =>
  new AiCatalogRepository(
    stand.prisma as unknown as PrismaService,
    new AuditService(new AuditRepository()),
  ).sync(readCatalog(catalogBody(...items)), new Date());

const on = { enabled: true, disabledReason: null };
const off = { enabled: false, disabledReason: null };

/** Each route once, with a body that an admin in Admin Mode would get through with. */
const routes = (one: string, two: string): [string, string, unknown?][] => [
  ['GET', MODELS],
  ['PATCH', `${MODELS}/${one}`, { enabled: false, expected: on, reason }],
  ['PUT', `${MODELS}/order`, { ids: [two, one], expectedIds: [one, two], reason }],
  ['POST', `${MODELS}/${one}/breaker`, { state: 'open', expectedManual: false, reason }],
  ['POST', `${MODELS}/catalog/refresh`, { reason }],
];

describe('access to every route', () => {
  async function seeded() {
    const one = await model(ONE, { priority: 1 });
    return routes(one, await model(TWO, { priority: 2 }));
  }
  async function expectUntouched(): Promise<void> {
    expect(await chain()).toEqual([ONE, TWO]);
    expect(await breakerKeys()).toEqual([]);
    expect(await queue().count()).toBe(0);
    expect(await journal()).toEqual([]);
  }

  it('answers 404 to a member and to a workspace owner, like a route that does not exist', async () => {
    const all = await seeded();
    for (const role of ['MEMBER', 'OWNER'] as const) {
      // With a second factor and Admin Mode on the session: only the role is missing.
      const userId = await createUser({ totpEnabledAt: new Date() });
      const slug = `ul951-${randomUUID().slice(0, 8)}`;
      await stand.prisma.workspace.create({
        data: { name: slug, slug, members: { create: { userId, role } } },
      });
      const header = await authorization(stand.apps[0]!, userId);
      await openAdminMode(stand.prisma, header);
      const missing = await call('GET', '/admin/no-such-route', header);
      expect(missing.status).toBe(404);
      for (const [method, path, body] of all) {
        const answer = await call(method, path, header, body);
        expect(answer.status, `${role} ${method} ${path}`).toBe(404);
        expect(answer.body).toEqual({
          ...missing.body,
          message: `Cannot ${method} /api${path}`,
        });
      }
    }
    await expectUntouched();
  });

  it('answers 401 without a session, and 403 to an admin without 2FA or outside Admin Mode', async () => {
    const all = await seeded();
    const { id, header, sessionId } = await admin();
    const expectAll = async (status: number, code: string, as: string | null) => {
      for (const [method, path, body] of all) {
        const answer = await call(method, path, as, body);
        expect([answer.status, answer.body.code], `${method} ${path}`).toEqual([status, code]);
      }
    };

    await expectAll(401, 'auth.unauthorized', null);
    await stand.prisma.session.update({
      where: { id: sessionId },
      data: { adminModeUntil: new Date(Date.now() - 1) },
    });
    await expectAll(403, 'platform.admin_mode_required', header);
    await openAdminMode(stand.prisma, header);
    await stand.prisma.user.update({ where: { id }, data: { totpEnabledAt: null } });
    await expectAll(403, 'platform.two_factor_required', header);
    await expectUntouched();
  });

  it('refuses a support session', async () => {
    const all = await seeded();
    const header = await impersonate(stand, await createUser());
    for (const [method, path, body] of all) {
      const { status, body: answer } = await call(method, path, header, body);
      const code = method === 'GET' ? 'impersonation.forbidden' : 'impersonation.read_only';
      expect([status, answer.code], `${method} ${path}`).toEqual([403, code]);
    }
    await expectUntouched();
  });

  it('lets an admin in Admin Mode through', async () => {
    const all = await seeded();
    const { id, header } = await admin();
    // The order first: switching a model off changes what it expects.
    for (const [method, path, body] of [all[0]!, all[2]!, all[1]!, all[3]!, all[4]!]) {
      const { status } = await call(method, path, header, body);
      expect(status, `${method} ${path}`).toBe(path.endsWith('/refresh') ? 202 : 200);
    }
    const records = await journal();
    expect(records.map(({ action }) => action)).toEqual([
      'ai_model.reorder',
      'ai_model.disable',
      'ai_model.breaker',
      'ai_catalog.refresh',
    ]);
    for (const record of records) expect(record).toMatchObject({ actorUserId: id, reason });
  });
});

describe('the switch', () => {
  it('moves a model into the chain, last, and out of it', async () => {
    await model(ONE, { priority: 1 });
    await model(TWO, { priority: 2 });
    const three = await model(THREE, { enabled: false });
    const { header } = await admin();
    const path = `${MODELS}/${three}`;

    const added = await call('PATCH', path, header, { enabled: true, expected: off, reason });

    expect(added.status).toBe(200);
    expect(added.body.models?.map(({ modelId, place }) => [modelId, place])).toEqual([
      [ONE, 1],
      [TWO, 2],
      [THREE, 3],
    ]);
    expect(await chain()).toEqual([ONE, TWO, THREE]);
    const removed = await call('PATCH', path, header, { enabled: false, expected: on, reason });
    expect(removed.status).toBe(200);
    expect(await chain()).toEqual([ONE, TWO]);
    expect(await journal()).toMatchObject([
      { action: 'ai_model.enable', targetId: three, before: off, after: on, reason },
      { action: 'ai_model.disable', targetId: three, before: on, after: off, reason },
    ]);
  });

  it('never goes on for a paid model or one without structured outputs', async () => {
    const { header } = await admin();
    for (const what of [{ isFree: false }, { supportsStructuredOutputs: false }]) {
      const id = await model(`vendor/${randomUUID()}`, { enabled: false, ...what });
      const before = await stored(id);
      const body = { enabled: true, expected: off, reason };
      const answer = await call('PATCH', `${MODELS}/${id}`, header, body);
      expect([answer.status, answer.body.code]).toEqual([409, 'admin.ai_model_unusable']);
      expect(await stored(id)).toEqual(before);
    }
    expect(await journal()).toEqual([]);
  });

  it('waits for a sync that runs, and then does not undo what it did', async () => {
    const id = await model(ONE, { enabled: false });
    const { header } = await admin();
    const body = { enabled: true, expected: off, reason };
    let answer: Promise<Answer> | undefined;

    await stand.prisma.$transaction(
      async (tx) => {
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await tx.aiModel.update({ where: { id }, data: { disabledReason: 'expiring' } });
        answer = call('PATCH', `${MODELS}/${id}`, header, body);
        await waitFor(async () => {
          if ((await waitingOn(stand.prisma, holder!.pid)) === null)
            throw new Error('The switch does not wait for the row yet');
        });
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );

    expect(await answer).toMatchObject({
      status: 409,
      body: {
        code: 'request.conflict',
        models: [{ id, enabled: false, disabledReason: 'expiring' }],
      },
    });
    expect((await stored(id)).enabled).toBe(false);
    expect(await journal()).toEqual([]);
  });
});

describe('the order', () => {
  it('goes to one of two admins who change it at once; the other gets it as it is now', async () => {
    const one = await model(ONE, { priority: 1 });
    const two = await model(TWO, { priority: 2 });
    const three = await model(THREE, { priority: 3 });
    const expectedIds = [one, two, three];
    const admins = [await admin(), await admin()];
    const orders = [
      [three, one, two],
      [two, three, one],
    ];

    const answers = await Promise.all(
      orders.map((ids, i) =>
        call(
          'PUT',
          `${MODELS}/order`,
          admins[i]!.header,
          { ids, expectedIds, reason },
          stand.apps[i],
        ),
      ),
    );

    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    const winner = answers.findIndex(({ status }) => status === 200);
    for (const { body } of answers)
      expect(body.models?.map(({ id }) => id)).toEqual(orders[winner]);
    expect(answers[1 - winner]!.body.code).toBe('request.conflict');
    const records = await journal();
    expect(records).toMatchObject([{ actorUserId: admins[winner]!.id }]);
  });

  it('outlives a catalog sync, before and after it is set', async () => {
    const one = await model(ONE);
    const two = await model(TWO);
    const { header } = await admin();
    const items = [catalogItem(ONE), catalogItem(TWO)];
    expect(await call('GET', MODELS, header)).toMatchObject({
      body: { models: [{ id: one }, { id: two }] },
    });

    // Between the list and the change: it refreshes the models, and changes nothing an admin sees to.
    expect(await sync(...items)).toMatchObject({ updated: 2 });
    const body = { ids: [two, one], expectedIds: [one, two], reason };
    expect((await call('PUT', `${MODELS}/order`, header, body)).status).toBe(200);
    expect(await sync(...items, catalogItem(THREE))).toMatchObject({ updated: 2, inserted: 1 });

    expect(await chain()).toEqual([TWO, ONE]);
    expect(await stored(two)).toMatchObject({ enabled: true, priority: 1 });
    expect(await stored(one)).toMatchObject({ enabled: true, priority: 2 });
  });

  it('is refused when it names a model that is not there', async () => {
    const one = await model(ONE);
    const { header } = await admin();
    const ids = [one, randomUUID()];
    const body = { ids, expectedIds: ids, reason };
    expect((await call('PUT', `${MODELS}/order`, header, body)).status).toBe(400);
    expect((await stored(one)).priority).toBe(0);
  });
});

describe('the breaker', () => {
  const first = { provider: 'openrouter', modelId: ONE };
  const breakers = () => stand.apps.map((app) => app.get(AiModelBreaker));
  const states = () =>
    Promise.all(breakers().map(async (breaker) => (await breaker.enter(first)).state));
  const set = (
    id: string,
    header: string,
    state: 'open' | 'closed',
    expectedManual: boolean,
    app = stand.apps[0]!,
  ) => call('POST', `${MODELS}/${id}/breaker`, header, { state, expectedManual, reason }, app);

  it('opened by hand holds on both instances and ends by itself', async () => {
    const id = await model(ONE);
    const { header } = await admin();

    const answer = await set(id, header, 'open', false);

    expect(answer).toMatchObject({
      status: 200,
      body: { models: [{ breaker: { state: 'open', cause: 'manual' } }] },
    });
    expect(await states()).toEqual(['forced', 'forced']);
    const seen = (await call('GET', MODELS, header, undefined, stand.apps[1])).body.models![0]!;
    expect(seen.breaker).toMatchObject({ state: 'open', cause: 'manual' });
    expect(seen.breaker.leftMs).toBeGreaterThan(800_000);
    expect(seen.breaker.leftMs).toBeLessThanOrEqual(900_000);

    // Its time passes.
    await stand.redis.pExpire(`ai:breaker:openrouter:${ONE}:forced`, 1);
    await expect.poll(states, WAIT).toEqual(['closed', 'closed']);
  });

  it('is closed only by an admin who saw that another had opened it', async () => {
    const id = await model(ONE);
    const [a, b] = [await admin(), await admin()];
    await set(id, a.header, 'open', false);

    const blind = await set(id, b.header, 'closed', false, stand.apps[1]);
    expect(blind).toMatchObject({
      status: 409,
      body: { code: 'request.conflict', models: [{ breaker: { cause: 'manual' } }] },
    });
    expect(await states()).toEqual(['forced', 'forced']);

    const seen = await set(id, b.header, 'closed', true, stand.apps[1]);
    expect(seen.body.models).toMatchObject([{ breaker: { state: 'closed', cause: null } }]);
    expect(await states()).toEqual(['closed', 'closed']);
    expect((await set(id, a.header, 'open', true)).status).toBe(409);
    expect((await journal()).map(({ action, actorUserId }) => [action, actorUserId])).toEqual([
      ['ai_model.breaker', a.id],
      ['ai_model.breaker', b.id],
    ]);
    // The same once more inside Redis, for two who read the state at once.
    expect(await breakers()[0]!.set(first, 'closed', true)).toBe('changed');
  });

  it('closed by hand forgets what the failures did; the list tells each state', async () => {
    const id = await model(ONE);
    const { header } = await admin();
    const shown = async () => (await call('GET', MODELS, header)).body.models![0]!.breaker;
    const pass = await breakers()[0]!.enter(first);
    await breakers()[0]!.failed(first, pass, { upstream: true, retryAfterMs: 60_000 });
    expect(await shown()).toMatchObject({ state: 'open', cause: 'upstream' });
    await stand.redis.del(`ai:breaker:openrouter:${ONE}:open`);
    expect(await shown()).toEqual({ state: 'half_open', cause: null, leftMs: null });

    expect((await set(id, header, 'closed', false)).status).toBe(200);

    expect(await shown()).toEqual({ state: 'closed', cause: null, leftMs: null });
    expect(await states()).toEqual(['closed', 'closed']);
  });

  it('is unknown without Redis: the list still answers, a change says 503', async () => {
    const id = await model(ONE);
    const { header } = await admin();
    const [breaker] = breakers();
    const { redisUrl } = breaker as unknown as { redisUrl: string };
    const connectTo = (url: string) => {
      breaker!.onApplicationShutdown();
      Object.assign(breaker!, { redisUrl: url });
    };
    cleanups.push(() => {
      connectTo(redisUrl);
    });
    connectTo('redis://127.0.0.1:1');

    expect(await call('GET', MODELS, header)).toMatchObject({
      status: 200,
      body: { models: [{ id, place: 1, breaker: { state: 'unknown', leftMs: null } }] },
    });
    expect(await set(id, header, 'open', false)).toMatchObject({
      status: 503,
      body: { code: 'service.unavailable' },
    });
    expect(await journal()).toEqual([]);
  });
});

describe('the catalog refresh', () => {
  it(
    'is one job for two who ask, whichever api they ask, and a new one once it has run',
    async () => {
      const { header } = await admin();
      const ask = (app: INestApplication) =>
        call('POST', `${MODELS}/catalog/refresh`, header, { reason }, app);

      expect(await ask(stand.apps[0]!)).toEqual({ status: 202, body: { queued: true } });
      expect(await ask(stand.apps[1]!)).toEqual({ status: 202, body: { queued: false } });

      const jobs = await queue().getJobs(['waiting']);
      expect(jobs.map(({ name, data }) => [name, data as unknown])).toEqual([['sync', {}]]);
      expect((await journal()).map(({ action }) => action)).toEqual([
        'ai_catalog.refresh',
        'ai_catalog.refresh',
      ]);

      // The worker's place, without the provider. A run that fails must not block the next one.
      const url = stand.apps[0]!.get(ConfigService).getOrThrow<string>('REDIS_URL');
      const worker = new Worker(
        QUEUES.aiCatalogSync,
        () => Promise.reject(new Error('The model catalog was not used')),
        { connection: { url } },
      );
      cleanups.push(() => worker.close());
      await expect.poll(() => queue().getFailedCount(), WAIT).toBe(1);
      expect((await ask(stand.apps[0]!)).body).toEqual({ queued: true });
    },
    caseTimeout(2),
  );
});

it('changes nothing when the record cannot be written', async () => {
  const one = await model(ONE, { priority: 1 });
  const two = await model(TWO, { priority: 2 });
  const { header } = await admin();
  const record = vi.spyOn(stand.apps[0]!.get(AuditService), 'record');
  for (const [method, path, body] of routes(one, two).slice(1)) {
    record.mockRejectedValueOnce(new Error('away'));
    expect((await call(method, path, header, body)).status, `${method} ${path}`).toBe(500);
  }
  expect(record).toHaveBeenCalledTimes(4);
  expect(await chain()).toEqual([ONE, TWO]);
  expect(await breakerKeys()).toEqual([]);
  expect(await queue().count()).toBe(0);
  expect(await journal()).toEqual([]);
});

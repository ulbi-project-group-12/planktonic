// UL-950: the own AI provider of a workspace on real Postgres and Redis: its line, its counters, its
// gate, and what its owner sees of a refused key. Who answers a call: ai-own-provider.spec.ts.
import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import { afterEach, describe, expect, it } from 'vitest';
import type { AiProviderCheckErrorCode } from '@app/contracts';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { chatGateOf } from '../../src/modules/ai/ai-chat-gate.js';
import { AiRunLostError } from '../../src/modules/ai/ai-errors.js';
import { AiGateWaiters } from '../../src/modules/ai/ai-gate-waiters.js';
import {
  AI_GENERATE_JOB,
  AI_PRIORITY,
  aiGenerateJobOptions,
} from '../../src/modules/ai/ai-priority.js';
import { countInDay } from '../../src/modules/ai/ai-request-limits.js';
import { AiRequestsRepository } from '../../src/modules/ai/ai-requests.repository.js';
import { AiTokenBudget } from '../../src/modules/ai/ai-token-budget.js';
import { AI_CHAT_GATE_KEY, ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { WorkspaceAiSettingsRepository } from '../../src/modules/ai/workspace-ai-settings.repository.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const prisma = () => stand.prisma as unknown as PrismaService;
const AT = Date.parse('2027-01-01T12:00:00Z');

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A workspace; `own`: whether its provider is switched on, null without one. */
async function workspace(own: boolean | null): Promise<string> {
  const slug = `ul950-${randomUUID().slice(0, 8)}`;
  const { id } = await stand.prisma.workspace.create({ data: { name: slug, slug } });
  if (own !== null) {
    await stand.prisma.workspaceAiSettings.create({
      data: {
        ...{ workspaceId: id, baseUrl: 'https://api.example.com/v1', chatModel: 'm' },
        ...{
          apiKeyCiphertext: 'v1:sealed',
          apiKeyLast4: '0000',
          enabled: own,
          version: randomUUID(),
        },
      },
    });
  }
  return id;
}

async function request(workspaceId: string, ageMs: number): Promise<string> {
  const { id } = await stand.prisma.aiRequest.create({
    data: {
      ...{ userId: DEFAULT_AUTHOR_ID, workspaceId, kind: 'CATCHUP', scope: {} },
      ...{ clientRequestId: randomUUID(), priority: 1, createdAt: new Date(AT - ageMs) },
    },
  });
  return id;
}

describe('the line', () => {
  it('of a workspace with an own provider is its own, and it is in nobody else’s', async () => {
    const [own, off, none] = [await workspace(true), await workspace(false), await workspace(null)];
    const rows = new AiRequestsRepository(prisma());
    const ids = [
      await request(own, 50),
      await request(none, 40),
      await request(own, 30),
      await request(off, 20),
      await request(none, 10),
    ];

    const places = [];
    for (const id of ids) places.push(await rows.queuePosition((await rows.find(id))!));

    expect(places).toEqual([1, 1, 2, 2, 3]);
    expect((await rows.listQueuedIdsOf(own)).sort()).toEqual([ids[0]!, ids[2]!].sort());
  });
});

describe('the starts of summaries', () => {
  it('are found by their workspace while they are not over', async () => {
    const ids = [await workspace(true), await workspace(null)];
    const question = { id: randomUUID(), text: 'How is it going?' };
    const start = async (workspaceId: string, localDate: string, status: 'PENDING' | 'READY') => {
      const owner = { workspaceId, createdById: DEFAULT_AUTHOR_ID };
      const project = await stand.prisma.project.create({
        data: { workspaceId, key: `K${randomUUID().slice(0, 4).toUpperCase()}`, name: 'p' },
      });
      const channel = await stand.prisma.channel.create({
        data: { ...owner, projectId: project.id, type: 'PUBLIC', name: randomUUID().slice(0, 8) },
      });
      const config = await stand.prisma.standupConfig.create({
        data: {
          ...{
            projectId: project.id,
            channelId: channel.id,
            questions: [question],
            localTime: '09:00',
          },
          ...{ days: [1], tz: 'UTC', enabled: true, updatedById: DEFAULT_AUTHOR_ID },
        },
      });
      const run = await stand.prisma.standupRun.create({
        data: { configId: config.id, localDate, questions: [question] },
      });
      const runToken = randomUUID();
      await stand.prisma.standupSummary.create({
        data: { runId: run.id, runToken, status, requestedAt: new Date(AT) },
      });
      return runToken;
    };
    const token = await start(ids[0]!, '2026-12-10', 'PENDING');
    await start(ids[0]!, '2026-12-11', 'READY');
    await start(ids[1]!, '2026-12-10', 'PENDING');

    const rows = new AiRequestsRepository(prisma());

    expect(await rows.listPendingSummariesOf(ids[0]!)).toEqual([token]);
  });
});

describe('what a call says about the settings', () => {
  it('is stored for their version only, never over a later call, and keeps the version', async () => {
    const id = await workspace(true);
    const settings = new WorkspaceAiSettingsRepository(prisma());
    const stored = () =>
      stand.prisma.workspaceAiSettings.findUniqueOrThrow({ where: { workspaceId: id } });
    const { version } = await stored();
    const note = (of: string, at: number, code: AiProviderCheckErrorCode | null) =>
      settings.noteCheck(id, of, new Date(at), code);

    await note(randomUUID(), AT, 'ai.provider_unauthorized');
    expect((await stored()).lastCheckedAt).toBeNull();

    await note(version, AT, 'ai.provider_unauthorized');
    await note(version, AT - 1, null);
    expect(await stored()).toMatchObject({
      ...{ version, lastCheckedAt: new Date(AT), lastCheckError: 'ai.provider_unauthorized' },
    });

    await note(version, AT + 1, null);
    expect(await stored()).toMatchObject({ version, lastCheckError: null });
  });
});

describe('the day', () => {
  it('of an own provider is counted apart, and its budget is the owner’s', async () => {
    const budget = new AiTokenBudget(stand.apps[0]!.get(ConfigService).getOrThrow('REDIS_URL'));
    cleanups.push(() => {
      budget.onApplicationShutdown();
    });
    const [userId, workspaceId] = [randomUUID(), randomUUID()];
    const requests = { perUserPerDay: 2, perWorkspacePerDay: null };
    const reserve = (own: boolean, limit: number | null, id = randomUUID()) =>
      budget.reserve(
        { id, userId, workspaceId, tokens: 100, own },
        { perUserPerDay: 200, perWorkspacePerDay: limit },
        requests,
      );

    // The shared day of this person is full; the own one starts at nothing.
    expect(await reserve(false, 200)).toMatchObject({ allowed: true });
    expect(await reserve(false, 200)).toMatchObject({ allowed: true });
    expect(await reserve(false, 200)).toMatchObject({ allowed: false });
    const first = randomUUID();
    expect(await reserve(true, 150, first)).toMatchObject({ allowed: true });
    expect(await reserve(true, 150)).toMatchObject({ allowed: false, spent: 'WORKSPACE' });

    await budget.release(first);
    expect(await reserve(true, 150)).toMatchObject({ allowed: true });
  });
});

describe('the day a request is counted in when its workspace changes the provider', () => {
  const NO_LIMITS = { perUserPerDay: null, perWorkspacePerDay: null };
  const MANY = { perUserPerDay: 1_000, perWorkspacePerDay: null };
  const open = () => {
    const budget = new AiTokenBudget(stand.apps[0]!.get(ConfigService).getOrThrow('REDIS_URL'));
    cleanups.push(() => {
      budget.onApplicationShutdown();
    });
    return budget;
  };
  /** Tokens and requests of a person and of the workspace, in the shared day and in the own one. */
  async function counters(userId: string, workspaceId: string) {
    const [seconds] = await stand.redis.time();
    const day = String(Math.floor(Number(seconds) / 86_400));
    const read = async (own: boolean) => {
      const [at, user] = own ? [':own', `${workspaceId}:${userId}`] : ['', userId];
      const names = [
        `ai:budget${at}:u:${user}:${day}`,
        `ai:budget${at}:w:${workspaceId}:${day}`,
        `ai:requests${at}:u:${user}:${day}`,
        `ai:requests${at}:w:${workspaceId}:${day}`,
      ];
      const values = [];
      for (const name of names) values.push(Number((await stand.redis.get(name)) ?? '0'));
      return values;
    };
    return { shared: await read(false), own: await read(true) };
  }

  it('moves once, with its tokens left where they were spent', async () => {
    const budget = open();
    const of = { id: randomUUID(), userId: randomUUID(), workspaceId: randomUUID(), tokens: 100 };
    const now = () => counters(of.userId, of.workspaceId);
    await budget.reserve({ ...of, own: true }, NO_LIMITS, MANY);

    for (let again = 0; again < 2; again += 1) {
      expect(await budget.move(of, NO_LIMITS, MANY, 30)).toEqual({ allowed: true });
      expect(await now()).toEqual({ shared: [100, 100, 1, 1], own: [30, 30, 0, 0] });
    }
    await budget.settle(of.id, 75);
    expect(await now()).toEqual({ shared: [45, 45, 1, 1], own: [30, 30, 0, 0] });
  });

  it.each([
    ['the same provider', false],
    ['another one', true],
  ])('is made again for %s when it is gone, if that day has room', async (_who, own) => {
    const budget = open();
    const of = { id: randomUUID(), userId: randomUUID(), workspaceId: randomUUID(), tokens: 100 };
    const now = async () => (await counters(of.userId, of.workspaceId))[own ? 'own' : 'shared'];
    await budget.reserve(of, NO_LIMITS, MANY);
    await stand.redis.del(`ai:budget:r:${of.id}`);
    const before = await now();
    const full = { perUserPerDay: null, perWorkspacePerDay: before[1]! + 99 };

    expect(await budget.move({ ...of, own }, full, MANY, 30)).toMatchObject({
      ...{ allowed: false, spent: 'WORKSPACE', limit: 'TOKENS' },
    });
    expect(await now()).toEqual(before);

    const more = ([user, workspace, ...asked]: number[], tokens: number) => [
      ...[user! + tokens, workspace! + tokens],
      ...asked.map((number) => number + 1),
    ];
    for (let again = 0; again < 2; again += 1) {
      expect(await budget.move({ ...of, own }, NO_LIMITS, MANY, 30)).toEqual({ allowed: true });
      expect(await now()).toEqual(more(before, 100));
    }
    // 30 were spent before it was made again.
    await budget.settle(of.id, 75);
    expect(await now()).toEqual(more(before, 45));
  });

  it('is not made again for a request that is over', async () => {
    const budget = open();
    const repository = new AiRequestsRepository(prisma());
    const workspaceId = await workspace(null);
    const id = await request(workspaceId, 0);
    const startedAt = new Date();
    await repository.claim(id, startedAt);
    const settings = settingsStub({ 'ai.token_budgets': NO_LIMITS });
    const count = () =>
      countInDay(
        ...[budget, settings],
        { id, userId: DEFAULT_AUTHOR_ID, workspaceId, kind: 'CATCHUP' },
        ...[{ dailyTokenBudget: null }, 0],
        () => repository.isRunning(id, startedAt),
      );
    await count();
    await stand.prisma.aiRequest.update({ where: { id }, data: { status: 'CANCELLED' } });
    await budget.settleRequest(repository, id);

    await expect(count()).rejects.toBeInstanceOf(AiRunLostError);
    expect((await counters(DEFAULT_AUTHOR_ID, workspaceId)).own).toEqual([0, 0, 1, 1]);
  });

  it('charges a whole reservation where a call did not say what it cost', async () => {
    const budget = open();
    const of = { id: randomUUID(), userId: randomUUID(), workspaceId: randomUUID(), tokens: 100 };
    await budget.reserve(of, NO_LIMITS, MANY);
    await budget.keep(of.id);

    await budget.move({ ...of, own: true }, NO_LIMITS, MANY, 0);
    await budget.settle(of.id, 20);

    expect(await counters(of.userId, of.workspaceId)).toEqual({
      shared: [100, 100, 0, 0],
      own: [20, 20, 1, 1],
    });
  });

  it.each([
    ['requests', NO_LIMITS, { perUserPerDay: 1, perWorkspacePerDay: null }, 'USER'],
    ['requests', NO_LIMITS, { perUserPerDay: 9, perWorkspacePerDay: 1 }, 'WORKSPACE'],
    ['tokens', { perUserPerDay: 199, perWorkspacePerDay: null }, MANY, 'USER'],
    ['tokens', { perUserPerDay: null, perWorkspacePerDay: 199 }, MANY, 'WORKSPACE'],
  ])(
    'stays where it is when the other day has no room for %s',
    async (_what, tokens, requests, spent) => {
      const budget = open();
      const of = { userId: randomUUID(), workspaceId: randomUUID(), tokens: 100 };
      const id = randomUUID();
      await budget.reserve({ ...of, id: randomUUID() }, NO_LIMITS, MANY);
      await budget.reserve({ ...of, id, own: true }, NO_LIMITS, MANY);

      expect(await budget.move({ ...of, id }, tokens, requests, 0)).toMatchObject({
        ...{ allowed: false, spent },
      });

      expect(await counters(of.userId, of.workspaceId)).toEqual({
        shared: [100, 100, 1, 1],
        own: [100, 100, 1, 1],
      });
      await budget.settle(id, 0);
      expect((await counters(of.userId, of.workspaceId)).own).toEqual([0, 0, 1, 1]);
    },
  );

  it('gains and loses nothing, however often the providers change', async () => {
    const budget = open();
    const [userId, workspaceId] = [randomUUID(), randomUUID()];
    let seed = 950;
    const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    const TOKENS = 100;
    const LIMIT = 4;
    /** What each open request holds, by the rules told in words. */
    interface Held {
      id: string;
      own: boolean;
      total: number;
      before: number;
      keep: boolean;
      gone: boolean;
    }
    const held: Held[] = [];
    const charged = { shared: 0, own: 0 };
    const asked = { shared: 0, own: 0 };
    const side = (own: boolean) => (own ? 'own' : 'shared');
    const close = (one: Held) => {
      if (one.gone) return;
      const here = one.total - one.before;
      charged[side(one.own)] += one.keep ? Math.max(here, TOKENS) : here;
    };
    for (let step = 0; step < 400; step += 1) {
      const one = held[random(Math.max(1, held.length))];
      const requests = { perUserPerDay: 1_000, perWorkspacePerDay: null };
      const action = random(7);
      if (action === 0 || !one) {
        const own = random(2) === 0;
        const id = randomUUID();
        await budget.reserve({ id, userId, workspaceId, tokens: TOKENS, own }, NO_LIMITS, requests);
        asked[side(own)] += 1;
        held.push({ id, own, total: 0, before: 0, keep: false, gone: false });
      } else if (action === 1) {
        // A run has answered; another one follows.
        one.total += random(150);
      } else if (action === 2) {
        one.keep = true;
        await budget.keep(one.id);
      } else if (action === 3) {
        held.splice(held.indexOf(one), 1);
        await budget.settle(one.id, one.total);
        close(one);
      } else if (action === 4) {
        // It expires: what it reserved stays charged.
        await stand.redis.del(`ai:budget:r:${one.id}`);
        if (!one.gone) charged[side(one.own)] += TOKENS;
        one.gone = true;
      } else {
        const own = random(2) === 0;
        const stays = own === one.own && !one.gone;
        const full = !stays && random(LIMIT) === 0;
        const limits = { ...requests, ...(full && { perUserPerDay: asked[side(own)] }) };
        const { allowed } = await budget.move(
          { id: one.id, userId, workspaceId, tokens: TOKENS, own },
          NO_LIMITS,
          limits,
          one.total,
        );
        expect(allowed).toBe(!full);
        if (full || stays) continue;
        close(one);
        if (!one.gone) asked[side(one.own)] -= 1;
        asked[side(own)] += 1;
        Object.assign(one, { own, before: one.total, keep: false, gone: false });
      }
    }
    for (const one of held) {
      await budget.settle(one.id, one.total);
      close(one);
    }
    const all = (own: boolean) => {
      const [tokens, number] = [charged[side(own)], asked[side(own)]];
      return [tokens, tokens, number, number];
    };
    expect(await counters(userId, workspaceId)).toEqual({ shared: all(false), own: all(true) });
  }, 30_000);
});

describe('the gate', () => {
  it('a pause or a full minute of one workspace stops neither others nor its next settings', async () => {
    const app = stand.apps[0]!;
    const gate = app.get(ProviderGate);
    const facts = { enabled: true, version: 'v1', rpmLimit: 1, dailyTokenBudget: null };
    const [paused, full] = [chatGateOf(randomUUID(), facts), chatGateOf(randomUUID(), facts)];
    const ask = (chat: { key: string; limits?: typeof paused.limits }) =>
      gate.acquire(chat.key, AI_PRIORITY.INTERACTIVE, { cost: 1, limits: chat.limits });

    await gate.throttled(paused.key, 60 * 60_000);
    expect(await ask(full)).toMatchObject({ allowed: true });
    expect(await ask(full)).toMatchObject({ allowed: false, reason: 'minute' });

    expect(await ask(paused)).toMatchObject({ allowed: false });
    expect(await ask({ ...paused, key: `${paused.key}-next` })).toMatchObject({ allowed: true });
    expect(await ask({ key: AI_CHAT_GATE_KEY })).toMatchObject({ allowed: true });
  });

  it('has a pause after a call that hangs, twice as long after the next, until one gets through', async () => {
    const gate = stand.apps[0]!.get(ProviderGate);
    const facts = { enabled: true, version: 'v1', rpmLimit: null, dailyTokenBudget: null };
    const { key, limits } = chatGateOf(randomUUID(), facts);
    const pause = async () => {
      const decision = await gate.peek(key, AI_PRIORITY.INTERACTIVE, { limits });
      return decision.allowed ? 0 : Math.round(decision.retryInMs / 10_000) * 10_000;
    };

    await gate.hung(key);
    expect(await pause()).toBe(30_000);
    await gate.hung(key);
    expect(await pause()).toBe(60_000);

    await gate.succeeded(key);
    await stand.redis.del(`ai:gate:${key}:cooldown`);
    await gate.hung(key);
    expect(await pause()).toBe(30_000);
    expect(await gate.peek(AI_CHAT_GATE_KEY, AI_PRIORITY.INTERACTIVE)).toMatchObject({
      allowed: true,
    });
  });

  it('a request that sleeps is woken when the settings of its workspace change', async () => {
    const app = stand.apps[0]!;
    expect(app.get(SettingsService).loaded).toBe(true);
    const queue = app.get<Queue>(getQueueToken(QUEUES.aiGenerate));
    const id = await request(await workspace(true), 0);
    const options = aiGenerateJobOptions(id, AI_PRIORITY.INTERACTIVE);
    await queue.add(AI_GENERATE_JOB, { requestId: id }, { ...options, delay: 600_000 });
    // As after a run that ended in `moveToDelayed`.
    await stand.redis.hSet(queue.toKey(id), 'ats', '1');

    await app.get(AiGateWaiters).wakeWorkspace({ requests: [id, randomUUID()], summaries: [] });

    expect(await queue.getJobState(id)).not.toBe('delayed');
  });
});

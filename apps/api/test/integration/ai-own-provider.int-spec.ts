// UL-950: the own AI provider of a workspace on real Postgres and Redis: its line, its counters, its
// gate, and what its owner sees of a refused key. Who answers a call: ai-own-provider.spec.ts.
import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import { afterEach, describe, expect, it } from 'vitest';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { chatGateOf } from '../../src/modules/ai/ai-chat-gate.js';
import { AiGateWaiters } from '../../src/modules/ai/ai-gate-waiters.js';
import {
  AI_GENERATE_JOB,
  AI_PRIORITY,
  aiGenerateJobOptions,
} from '../../src/modules/ai/ai-priority.js';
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

describe('what a call says about the settings', () => {
  it('is stored for their version only, never over a later call, and keeps the version', async () => {
    const id = await workspace(true);
    const settings = new WorkspaceAiSettingsRepository(prisma());
    const stored = () =>
      stand.prisma.workspaceAiSettings.findUniqueOrThrow({ where: { workspaceId: id } });
    const { version } = await stored();
    const note = (of: string, at: number, code: string | null) =>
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

  it('a request that sleeps is woken when the settings of its workspace change', async () => {
    const app = stand.apps[0]!;
    expect(app.get(SettingsService).loaded).toBe(true);
    const queue = app.get<Queue>(getQueueToken(QUEUES.aiGenerate));
    const id = await request(await workspace(true), 0);
    const options = aiGenerateJobOptions(id, AI_PRIORITY.INTERACTIVE);
    await queue.add(AI_GENERATE_JOB, { requestId: id }, { ...options, delay: 600_000 });
    // As after a run that ended in `moveToDelayed`.
    await stand.redis.hSet(queue.toKey(id), 'ats', '1');

    await app.get(AiGateWaiters).wakeRequests([id, randomUUID()]);

    expect(await queue.getJobState(id)).not.toBe('delayed');
  });
});

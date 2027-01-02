// UL-387: the token day window of the provider gate on real Redis, through the embedder and a fake
// embeddings server, and the same script still counting chat calls one by one.
import { ConfigService } from '@nestjs/config';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { AiEmbedder } from '../../src/modules/ai/ai-embedder.js';
import { AI_PRIORITY, type AiPriority } from '../../src/modules/ai/ai-priority.js';
import {
  AI_CHAT_GATE_KEY,
  AI_EMBED_GATE_KEY,
  ProviderGate,
} from '../../src/modules/ai/provider-gate.js';
import { FakeEmbeddings } from '../fixtures/fake-embeddings.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const fake = new FakeEmbeddings();

/** A minute window no real minute boundary can cross. */
const WINDOW_MS = 10_000_000_000_000;
const DAY_MS = 86_400_000;
const { INTERACTIVE, BACKGROUND, BULK } = AI_PRIORITY;
const LIMITS = { rpm: 100, rpd: 1000, backgroundShare: 0.8 };

let gate: ProviderGate;

beforeAll(() => fake.start());
afterAll(() => fake.stop());
beforeEach(() => {
  fake.reset();
  const url = stand.apps[0]!.get(ConfigService).getOrThrow<string>('REDIS_URL');
  // The chat limits are far from the embedding ones: a mix-up shows at once.
  const settings = settingsStub({
    'ai.shared_limits': { rpm: 3, rpd: 3, backgroundShare: 0.3 },
  });
  gate = new ProviderGate(url, settings, { windowMs: WINDOW_MS });
});
afterEach(() => {
  gate.onApplicationShutdown();
});

const acquire = (cost: number, priority: AiPriority = INTERACTIVE) =>
  gate.acquire(AI_EMBED_GATE_KEY, priority, { limits: LIMITS, cost });

/** The counters of a key: the day's, its background part, the minute's. */
async function counters(key: string) {
  const prefix = `ai:gate:${key}`;
  const [day] = (await stand.redis.keys(`${prefix}:d:*`)).filter((name) => !name.endsWith(':bg'));
  const read = async (name: string) => Number((await stand.redis.get(name)) ?? 0);
  return {
    day: day === undefined ? 0 : await read(day),
    background: day === undefined ? 0 : await read(`${day}:bg`),
    minute: await read(`${prefix}:m:0`),
  };
}

it('fills the day by tokens and the minute by requests, and refuses until UTC midnight', async () => {
  expect(await acquire(600)).toMatchObject({ allowed: true });

  const refused = await acquire(401);

  expect(refused).toMatchObject({ allowed: false, reason: 'day' });
  const resetAt = refused.allowed ? 0 : (refused.resetAt ?? 0);
  expect(resetAt).toBeGreaterThan(Date.now() - 60_000);
  expect(resetAt % DAY_MS).toBe(0);
  // The refused call spent nothing, so exactly the rest still fits.
  expect(await counters(AI_EMBED_GATE_KEY)).toEqual({ day: 600, background: 0, minute: 1 });
  expect(await acquire(400)).toMatchObject({ allowed: true });
  expect(await acquire(1)).toMatchObject({ allowed: false, reason: 'day' });
});

it('keeps a fifth of the day for people', async () => {
  expect(await acquire(500, BULK)).toMatchObject({ allowed: true });
  expect(await acquire(300, BACKGROUND)).toMatchObject({ allowed: true });

  expect(await acquire(1, BULK)).toMatchObject({ allowed: false, reason: 'day' });
  expect(await acquire(200, INTERACTIVE)).toMatchObject({ allowed: true });
  expect(await counters(AI_EMBED_GATE_KEY)).toEqual({ day: 1000, background: 800, minute: 3 });
});

it('refuses background calls after one cost more than its estimate and went over their share', async () => {
  const slot = await acquire(700, BULK);
  await gate.settle(AI_EMBED_GATE_KEY, BULK, 200, slot.allowed ? slot.day : undefined);
  expect(await counters(AI_EMBED_GATE_KEY)).toMatchObject({ day: 900, background: 900 });

  for (const priority of [BACKGROUND, BULK]) {
    expect(await acquire(1, priority)).toMatchObject({ allowed: false, reason: 'day' });
  }
  // Spent tokens do not come back: people have what is left of the day, not the whole fifth.
  expect(await acquire(101, INTERACTIVE)).toMatchObject({ allowed: false, reason: 'day' });
  expect(await acquire(100, INTERACTIVE)).toMatchObject({ allowed: true });
});

it('looks with the same limits without taking anything', async () => {
  await acquire(600);

  const peek = (cost: number) =>
    gate.peek(AI_EMBED_GATE_KEY, INTERACTIVE, { limits: LIMITS, cost });
  expect(await peek(400)).toMatchObject({ allowed: true });
  expect(await peek(401)).toMatchObject({ allowed: false, reason: 'day' });
  expect((await counters(AI_EMBED_GATE_KEY)).day).toBe(600);
});

it('corrects a reservation up and down, never below 0, on the day it was made', async () => {
  const slot = await acquire(100, BULK);
  const day = slot.allowed ? slot.day : undefined;
  expect(day).toBeTypeOf('number');
  const settle = (delta: number, on = day) => gate.settle(AI_EMBED_GATE_KEY, BULK, delta, on);

  await settle(50);
  expect(await counters(AI_EMBED_GATE_KEY)).toMatchObject({ day: 150, background: 150 });
  await settle(-120);
  expect(await counters(AI_EMBED_GATE_KEY)).toMatchObject({ day: 30, background: 30 });
  // A person's call leaves the background part alone.
  await gate.settle(AI_EMBED_GATE_KEY, INTERACTIVE, 5, day);
  expect(await counters(AI_EMBED_GATE_KEY)).toMatchObject({ day: 35, background: 30 });
  await settle(-1000);
  expect(await counters(AI_EMBED_GATE_KEY)).toMatchObject({ day: 0, background: 0 });
  // The counter still goes away by itself.
  const key = `ai:gate:${AI_EMBED_GATE_KEY}:d:${String(day)}`;
  expect(await stand.redis.pTTL(key)).toBeGreaterThan(DAY_MS);

  await acquire(10);
  await settle(-10, day! - 1);
  expect(Number(await stand.redis.get(key))).toBe(10);
});

it('counts chat calls as before: one each, against the setting', async () => {
  const chat = () => gate.acquire(AI_CHAT_GATE_KEY, INTERACTIVE);
  await acquire(900);

  for (let call = 0; call < 3; call += 1) expect(await chat()).toEqual({ allowed: true });
  expect(await chat()).toMatchObject({ allowed: false, reason: 'day' });
  expect(await counters(AI_CHAT_GATE_KEY)).toEqual({ day: 3, background: 0, minute: 3 });
});

function embedder() {
  const config = {
    baseURL: fake.baseUrl,
    apiKey: 'int-test-key',
    model: 'fake-embed',
    batchSize: 10,
    limits: LIMITS,
  };
  return new AiEmbedder(config, gate);
}

it('spends what the provider counted, not the estimate', async () => {
  fake.answer = { promptTokens: 42 };

  await embedder().embed({ inputs: ['a'.repeat(200)], priority: BULK });

  expect(await counters(AI_EMBED_GATE_KEY)).toEqual({ day: 42, background: 42, minute: 1 });
});

it('pauses its key after a 429, keeps the reservation and leaves chat alone', async () => {
  fake.failures = [{ status: 429, retryAfter: 30 }];
  const embed = () => embedder().embed({ inputs: ['a'.repeat(200)], priority: INTERACTIVE });

  await expect(embed()).rejects.toMatchObject({
    name: 'ProviderGateBusyError',
    key: AI_EMBED_GATE_KEY,
    retryInMs: 30_000,
  });
  await expect(embed()).rejects.toMatchObject({
    name: 'ProviderGateBusyError',
    key: AI_EMBED_GATE_KEY,
    reason: 'cooldown',
  });

  expect(fake.requests).toHaveLength(1);
  expect(await counters(AI_EMBED_GATE_KEY)).toEqual({ day: 100, background: 0, minute: 1 });
  expect(await gate.peek(AI_CHAT_GATE_KEY, INTERACTIVE)).toEqual({
    allowed: true,
    room: { left: 3, nextWindowInMs: expect.any(Number) as number },
  });
});

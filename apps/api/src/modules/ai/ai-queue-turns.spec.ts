// UL-848: the line of waiting requests, with random loads. The real AiGenerateProcessor runs on a
// model of the gate, of the queue and of the table, on a clock of its own. A failed run prints its
// seed; the same rules on Redis and BullMQ are in test/integration/ai-gate-release.int-spec.ts.
import { Logger } from '@nestjs/common';
import { DelayedError, type Job } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import { AI_LINE_WAKE_MS } from './ai-gate-waiters.js';
import { AiGenerateProcessor } from './ai-generate.processor.js';
import {
  AI_PRIORITY,
  AI_QUEUE_MAX_WAIT_MS,
  type AiGenerateJob,
  type AiPriority,
} from './ai-priority.js';
import type { AiRequestRow } from './ai-requests.repository.js';
import { AiTokenBudgetStub } from './ai-token-budget.testing.js';
import { noModelRests } from './ai-model-rest.testing.js';
import {
  type AiSharedLimits,
  gateLimits,
  isRaised,
  ProviderGate,
  ProviderGateBusyError,
  type ProviderGateDecision,
} from './provider-gate.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = Date.parse('2027-01-01T12:00:00Z');
const CONCURRENCY = 4;

/** A small generator with a seed (mulberry32). */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

interface Sleeper {
  id: string;
  priority: number;
  data: AiGenerateJob;
  state: 'waiting' | 'active' | 'delayed' | 'gone';
  order: number;
  wakeAt: number;
  attemptsStarted: number;
}

/** Everything one run knows. Times are of the fake clock. */
function world(limits: AiSharedLimits, random: () => number) {
  const values = { 'ai.shared_limits': limits };
  const settings = settingsStub(values);
  const real = new ProviderGate('redis://127.0.0.1:1', settings);
  const rows = new Map<string, AiRequestRow>();
  const jobs = new Map<string, Sleeper>();
  const counts = new Map<string, number>();
  const calls: { id: string; at: number; paid: boolean }[] = [];
  /** When each job asked a gate that refused it. */
  const refusals: number[] = [];
  const running: { at: number; done: () => void }[] = [];
  const gate = { epoch: 0, pausedUntil: 0, outOn: -1, throttle: 0 };
  let order = 0;
  /** The timer of `AiGateWaiters.lineShortened`. */
  let lineWakeAt = Infinity;

  const count = (key: string) => counts.get(key) ?? 0;
  const slotOf = (at: number) => Math.floor(at / MINUTE);
  const dayOf = (at: number) => Math.floor(at / DAY);

  /** GATE_SCRIPT of provider-gate.ts. */
  function check(priority: AiPriority, consume: boolean): ProviderGateDecision {
    const now = Date.now();
    const { background, rpm, rpd, backgroundRpm, backgroundRpd } = gateLimits(
      values['ai.shared_limits'],
      priority,
    );
    const [slot, day] = [`m${String(slotOf(now))}`, `d${String(dayOf(now))}`];
    const left = Math.min(
      rpm - count(slot),
      background ? backgroundRpm - count(`${slot}bg`) : Infinity,
    );
    const leftToday = Math.min(
      rpd - count(day),
      background ? backgroundRpd - count(`${day}bg`) : Infinity,
    );
    const reset = (dayOf(now) + 1) * DAY;
    if (gate.outOn === dayOf(now) || leftToday < 1) {
      return { allowed: false, reason: 'day', retryInMs: Math.max(reset, gate.pausedUntil) - now };
    }
    if (gate.pausedUntil > now) {
      return { allowed: false, reason: 'cooldown', retryInMs: gate.pausedUntil - now };
    }
    const nextWindowInMs = (slotOf(now) + 1) * MINUTE - now;
    if (left < 1) return { allowed: false, reason: 'minute', retryInMs: nextWindowInMs };
    if (!consume) {
      return { allowed: true, room: { left: Math.min(left, leftToday), nextWindowInMs } };
    }
    for (const key of [slot, day]) {
      counts.set(key, count(key) + 1);
      if (background) counts.set(`${key}bg`, count(`${key}bg`) + 1);
    }
    return { allowed: true };
  }

  function pause(ms: number): void {
    gate.pausedUntil = Math.max(gate.pausedUntil, Date.now() + ms);
    if (ms > 5 * MINUTE) gate.outOn = dayOf(Date.now());
  }

  const move = (id: string, from: string, change: Partial<AiRequestRow>) => {
    const row = rows.get(id);
    if (row?.status !== from) return Promise.resolve(false);
    Object.assign(row, change);
    return Promise.resolve(true);
  };
  const before = (a: AiRequestRow, b: AiRequestRow) =>
    a.priority - b.priority ||
    a.createdAt.getTime() - b.createdAt.getTime() ||
    (a.id < b.id ? -1 : 1);
  const repository = {
    find: (id: string) => Promise.resolve({ ...rows.get(id)! }),
    claim: (id: string, startedAt: Date) => move(id, 'QUEUED', { status: 'RUNNING', startedAt }),
    putBack: (id: string, startedAt: Date | null) =>
      move(id, 'RUNNING', { status: 'QUEUED', startedAt }),
    finish: (id: string) => move(id, 'RUNNING', { status: 'DONE', finishedAt: new Date() }),
    fail: (id: string, from: string, errorCode: string) =>
      move(id, from, { status: 'ERROR', errorCode, finishedAt: new Date() }),
    isRunning: () => Promise.resolve(true),
    recordLateTokens: () => Promise.resolve(),
    findSpent: () => Promise.resolve(null),
    queuePosition: (row: AiRequestRow) =>
      Promise.resolve(
        1 +
          [...rows.values()].filter((other) => other.status === 'QUEUED' && before(other, row) < 0)
            .length,
      ),
  };

  const processor = new AiGenerateProcessor(
    repository as never,
    { stateOf: () => Promise.resolve('readable') } as never,
    { publish: () => undefined } as never,
    { listen: () => Promise.resolve() } as never,
    [
      {
        kind: 'CATCHUP',
        run: async ({ request: { id, priority } }) => {
          const slot = check(priority as AiPriority, true);
          if (!slot.allowed) throw new ProviderGateBusyError(slot);
          const refused = gate.throttle > 0;
          if (refused) gate.throttle -= 1;
          calls.push({ id, at: Date.now(), paid: !refused });
          await new Promise<void>((done) => {
            running.push({ at: Date.now() + 1_000 + Math.floor(random() * 8_000), done });
          });
          if (refused) {
            const retryInMs = random() < 0.5 ? 20_000 : 10 * MINUTE;
            pause(retryInMs);
            throw new ProviderGateBusyError({ reason: 'cooldown', retryInMs });
          }
          return {
            result: { text: 'ok', sufficient: true, citations: [] },
            ...{ model: 'm', tokensIn: 1, tokensOut: 1 },
          };
        },
      },
    ],
    {
      peek: (_key: string, priority: AiPriority) => {
        const decision = check(priority, false);
        if (!decision.allowed) refusals.push(Date.now());
        return Promise.resolve(decision);
      },
      epoch: () => Promise.resolve(String(gate.epoch)),
      turnMs: real.turnMs.bind(real),
      estimateWaitMs: () => Promise.resolve(undefined),
    } as never,
    new MetricsService(),
    settings,
    new AiTokenBudgetStub(),
    noModelRests,
  );

  const toWaiting = (job: Sleeper) => {
    job.state = 'waiting';
    job.order = order++;
  };

  /** What BullMQ does with one job. */
  async function start(job: Sleeper): Promise<void> {
    job.state = 'active';
    job.attemptsStarted += 1;
    if (job.attemptsStarted > 1_000) throw new Error(`${job.id} never sleeps`);
    try {
      await processor.process(
        {
          data: job.data,
          attemptsMade: 0,
          attemptsStarted: job.attemptsStarted,
          opts: { attempts: 2 },
          updateData: (data: AiGenerateJob) => Promise.resolve(void (job.data = data)),
          moveToDelayed: (wakeAt: number) => {
            if (!Number.isFinite(wakeAt)) return Promise.reject(new Error('sleeps for ever'));
            Object.assign(job, { state: 'delayed', wakeAt });
            return Promise.resolve();
          },
          promote: () => {
            if (job.state !== 'delayed') return Promise.reject(new Error('not delayed'));
            toWaiting(job);
            return Promise.resolve();
          },
        } as unknown as Job<AiGenerateJob>,
        'token',
      );
      job.state = 'gone';
    } catch (error) {
      if (!(error instanceof DelayedError)) throw error;
    }
  }

  const settled = () => new Promise((resolve) => setImmediate(resolve));
  async function runReady(): Promise<void> {
    for (;;) {
      await settled();
      const active = [...jobs.values()].filter(({ state }) => state === 'active').length;
      const [next] = [...jobs.values()]
        .filter(({ state }) => state === 'waiting')
        .sort((a, b) => a.priority - b.priority || a.order - b.order);
      if (!next || active >= CONCURRENCY) return;
      failures.push(start(next));
    }
  }
  const failures: Promise<void>[] = [];

  /** Goes on to `until`, one event after another. */
  async function runTo(until: number): Promise<void> {
    await runReady();
    for (;;) {
      const asleep = [...jobs.values()].filter(({ state }) => state === 'delayed');
      const next = Math.min(
        lineWakeAt,
        ...asleep.map(({ wakeAt }) => wakeAt),
        ...running.map(({ at }) => at),
      );
      if (next > until) break;
      vi.setSystemTime(Math.max(next, Date.now()));
      for (const job of asleep.sort((a, b) => a.wakeAt - b.wakeAt)) {
        if (job.wakeAt <= Date.now()) toWaiting(job);
      }
      for (const call of running.splice(0)) {
        if (call.at <= Date.now()) call.done();
        else running.push(call);
      }
      if (lineWakeAt <= Date.now()) {
        lineWakeAt = Infinity;
        const decision = check(AI_PRIORITY.INTERACTIVE, false);
        if (decision.allowed || decision.reason === 'minute') wakeAll();
      }
      await runReady();
    }
    vi.setSystemTime(until);
  }

  /** What AiGateWaiters does. */
  function wakeAll(): void {
    gate.epoch += 1;
    [...jobs.values()]
      .filter(({ state }) => state === 'delayed')
      .sort((a, b) => rows.get(a.id)!.createdAt.getTime() - rows.get(b.id)!.createdAt.getTime())
      .forEach(toWaiting);
  }

  return {
    ...{ rows, jobs, calls, refusals, gate, counts, runTo, pause },
    add(priority: AiPriority): void {
      const id = `r${String(rows.size).padStart(5, '0')}`;
      rows.set(id, {
        ...{ id, userId: 'u', kind: 'CATCHUP', priority, status: 'QUEUED' },
        ...{ createdAt: new Date(), startedAt: null },
      } as AiRequestRow);
      const job = { id, priority, data: { requestId: id }, wakeAt: 0, attemptsStarted: 0 };
      jobs.set(id, { ...job, state: 'waiting', order: order++ });
    },
    /** What AiRequestsService does with a request that waits; any other one is left alone. */
    cancel(id: string): void {
      const row = rows.get(id)!;
      if (row.status !== 'QUEUED') return;
      Object.assign(row, { status: 'CANCELLED', finishedAt: new Date() });
      const job = jobs.get(id)!;
      if (job.state !== 'active') job.state = 'gone';
      lineWakeAt = Math.min(lineWakeAt, Date.now() + AI_LINE_WAKE_MS);
    },
    release(): void {
      Object.assign(gate, { pausedUntil: 0, outOn: -1 });
      wakeAll();
    },
    setLimits(next: AiSharedLimits): void {
      const raised = isRaised(values['ai.shared_limits'], next);
      values['ai.shared_limits'] = next;
      if (raised) wakeAll();
    },
    finish: () => Promise.all(failures),
  };
}

type World = ReturnType<typeof world>;

const firstPaid = ({ calls }: World, id: string) =>
  calls.find((call) => call.id === id && call.paid)?.at;

/** How many requests of the same priority that came later were answered first. */
function overtakers(w: World, id: string): number {
  const row = w.rows.get(id)!;
  const at = firstPaid(w, id) ?? Infinity;
  return [...w.rows.values()].filter(
    (other) =>
      other.priority === row.priority && other.id > id && (firstPaid(w, other.id) ?? Infinity) < at,
  ).length;
}

beforeEach(() => {
  vi.useFakeTimers({ now: START, toFake: ['Date'] });
  for (const level of ['log', 'warn'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('requests that wait for the minute', () => {
  const limits = { rpm: 5, rpd: 10_000, backgroundShare: 0.4 };

  it('wake by turns and run in their order', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const w = world(limits, () => 0.5);
    for (let i = 0; i < 30; i += 1) w.add(AI_PRIORITY.USER_ACTION);
    await w.runTo(START + 10_000);
    const asked = w.refusals.length;

    await w.runTo(START + 7 * MINUTE);
    await w.finish();

    const order = w.calls.map(({ id }) => id);
    expect(order).toEqual([...order].sort());
    expect(order).toHaveLength(30);
    // Each woke for its own window only, so no one asked in vain again.
    expect(w.refusals.length).toBe(asked);
  });

  it('are not overtaken by one that comes when their window opens', async () => {
    const w = world(limits, () => 0.5);
    for (let i = 0; i < 12; i += 1) w.add(AI_PRIORITY.INTERACTIVE);
    await w.runTo(START + MINUTE);
    // Before the sleepers of this window have woken.
    for (let i = 0; i < 5; i += 1) w.add(AI_PRIORITY.INTERACTIVE);

    await w.runTo(START + 5 * MINUTE);
    await w.finish();

    expect([...w.rows.keys()].map((id) => overtakers(w, id)).filter((n) => n > 0)).toEqual([]);
    expect(w.calls).toHaveLength(17);
  });
});

describe('cancelled requests', () => {
  it('leave their windows to those behind them', async () => {
    const w = world({ rpm: 20, rpd: 10_000, backgroundShare: 1 }, () => 0.5);
    for (let i = 0; i < 120; i += 1) w.add(AI_PRIORITY.USER_ACTION);
    await w.runTo(START + 50_000);
    expect(w.calls).toHaveLength(20);

    for (const id of [...w.rows.keys()].slice(0, 100)) w.cancel(id);
    await w.runTo(START + 2 * MINUTE);
    await w.finish();

    expect(w.calls).toHaveLength(40);
    expect([...w.rows.values()].filter(({ status }) => status === 'QUEUED')).toEqual([]);
  });
});

describe('random loads', () => {
  it.each(Array.from({ length: 60 }, (_, i) => 848_000 + i))('seed %i', async (seed) => {
    const random = randomFrom(seed);
    vi.spyOn(Math, 'random').mockImplementation(random);
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
    const someLimits = () => ({
      rpm: pick([2, 5, 20]),
      rpd: pick([15, 200, 10_000]),
      backgroundShare: pick([0, 0.3, 1]),
    });
    const w = world(someLimits(), random);
    let at = START;

    for (let step = 0; step < 60; step += 1) {
      const what = random();
      if (what < 0.6) {
        const priority = pick([
          AI_PRIORITY.INTERACTIVE,
          AI_PRIORITY.INTERACTIVE,
          AI_PRIORITY.USER_ACTION,
          AI_PRIORITY.BACKGROUND,
        ]);
        for (let i = pick([1, 1, 3, 12]); i > 0; i -= 1) w.add(priority);
      } else if (what < 0.7) w.gate.throttle += 1;
      else if (what < 0.75) w.pause(pick([30_000, 20 * MINUTE]));
      else if (what < 0.85) w.release();
      else if (what < 0.92) w.setLimits(someLimits());
      else for (const id of w.rows.keys()) if (random() < 0.5) w.cancel(id);
      at += pick([0, 50, 5_000, 30_000, 3 * MINUTE]);
      await w.runTo(at);
    }
    // The provider is well again and there is room for everybody: the line has to end.
    w.gate.throttle = 0;
    w.setLimits({ rpm: 20, rpd: 100_000, backgroundShare: 1 });
    w.release();
    await w.runTo(at + (Math.ceil(w.rows.size / 20) + 3) * MINUTE);
    await w.finish();

    for (const row of w.rows.values()) {
      const paid = w.calls.filter(({ id, paid }) => id === row.id && paid);
      expect(paid.length, `${row.id} ${row.status}`).toBe(row.status === 'DONE' ? 1 : 0);
      if (row.status === 'DONE' || row.status === 'CANCELLED') continue;
      // Only a person's request ends without an answer, at its limit and not before or long after.
      expect(row).toMatchObject({
        ...{ status: 'ERROR', priority: AI_PRIORITY.INTERACTIVE, errorCode: 'ai.queue_timeout' },
      });
      const waited = row.finishedAt!.getTime() - row.createdAt.getTime();
      expect(waited).toBeGreaterThan(AI_QUEUE_MAX_WAIT_MS);
      expect(waited).toBeLessThan(AI_QUEUE_MAX_WAIT_MS + 15_000);
    }
  });
});

describe('a busy hour', () => {
  /** New requests all the time, a little under what the limit lets through. */
  async function hour(seed: number): Promise<World> {
    const random = randomFrom(seed);
    vi.spyOn(Math, 'random').mockImplementation(random);
    const w = world({ rpm: 10, rpd: 100_000, backgroundShare: 1 }, random);
    for (let i = 0; i < 40; i += 1) w.add(AI_PRIORITY.USER_ACTION);
    for (let at = START; at < START + 60 * MINUTE; at += 7_000) {
      await w.runTo(at);
      w.add(AI_PRIORITY.USER_ACTION);
    }
    await w.runTo(START + 75 * MINUTE);
    await w.finish();
    return w;
  }

  it.each([1, 2, 3, 4, 5])('lets nobody wait behind many newer ones (seed %i)', async (seed) => {
    const w = await hour(seed);

    expect([...w.rows.values()].every(({ status }) => status === 'DONE')).toBe(true);
    const worst = Math.max(...[...w.rows.keys()].map((id) => overtakers(w, id)));
    expect(worst).toBeLessThanOrEqual(10);
    // Not the whole line every minute: a request asks in vain about once.
    expect(w.refusals.length).toBeLessThan(1.5 * w.rows.size);
  });
});

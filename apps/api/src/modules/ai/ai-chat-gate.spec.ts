// UL-950: where the requests of a workspace with its own AI provider wait, and which limits it has.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { settingsStub } from '../../core/settings/settings.testing.js';
import {
  chatGateOf,
  OWN_SLOT_WAIT_MS,
  type OwnProviderFacts,
  OwnProviderSlots,
} from './ai-chat-gate.js';
import { AI_PRIORITY } from './ai-priority.js';
import { AiDayFullError } from './ai-errors.js';
import { countInDay, dailyRefusal, spentDayRefusal } from './ai-request-limits.js';
import { queuePlace } from './ai-request-view.js';
import type { AiRequestRow } from './ai-requests.repository.js';
import { type AiTokenBudget, reserveTokensOf } from './ai-token-budget.js';
import { AiTokenBudgetStub } from './ai-token-budget.testing.js';

const own: OwnProviderFacts = {
  enabled: true,
  version: 'v1',
  rpmLimit: 7,
  dailyTokenBudget: 50_000,
};
const OWN_KEY = 'chat:ws:ws-1:v1';

describe('chatGateOf', () => {
  it.each([null, undefined, { ...own, enabled: false }])('is the shared one for %o', (settings) => {
    expect(chatGateOf('ws-1', settings)).toEqual({ key: 'chat:shared', own: null });
  });

  it('is the workspace’s own, and a new one for each version', () => {
    expect(chatGateOf('ws-1', own)).toMatchObject({ key: OWN_KEY, limits: { rpm: 7 } });
    expect(chatGateOf('ws-1', { ...own, version: 'v2' }).key).toBe('chat:ws:ws-1:v2');
    expect(chatGateOf('ws-1', { ...own, rpmLimit: null }).limits!.rpm).toBeGreaterThan(1e6);
  });
});

describe('OwnProviderSlots', () => {
  it('gives one to a workspace and no more than its number to all', () => {
    const slots = new OwnProviderSlots(2);

    expect([slots.take('a'), slots.take('a'), slots.take('b'), slots.take('c')]).toEqual([
      ...[true, false, true, false],
    ]);
    slots.free('a');
    expect(slots.take('c')).toBe(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives a free one to who has waited longest; who had a turn waits behind the others', () => {
    vi.useFakeTimers({ now: 0 });
    const slots = new OwnProviderSlots(1);
    slots.take('slow');
    expect([slots.take('a'), slots.take('b')]).toEqual([false, false]);
    // A second job of the one at work does not wait yet.
    expect(slots.take('slow')).toBe(false);
    slots.free('slow');

    expect([slots.take('slow'), slots.take('b'), slots.take('a')]).toEqual([false, false, true]);
    slots.free('a');
    expect([slots.take('slow'), slots.take('b')]).toEqual([false, true]);
    slots.free('b');
    expect(slots.take('slow')).toBe(true);
  });

  it('holds no place for one that asks no more', () => {
    vi.useFakeTimers({ now: 0 });
    const slots = new OwnProviderSlots(1);
    slots.take('slow');
    slots.take('gone');
    vi.setSystemTime(4 * OWN_SLOT_WAIT_MS);
    slots.take('a');
    slots.free('slow');
    expect(slots.take('a')).toBe(false);

    vi.setSystemTime(4 * OWN_SLOT_WAIT_MS + 1);
    expect(slots.take('a')).toBe(true);
  });

  it('is not given back by a job of the same workspace that got none', () => {
    const slots = new OwnProviderSlots(2);
    const working = slots.placeOf('ws-1');
    const refused = slots.placeOf('ws-1');
    expect([working.take(), refused.take()]).toEqual([true, false]);

    refused.leave();
    expect(slots.placeOf('ws-1').take()).toBe(false);

    working.leave();
    expect(slots.placeOf('ws-1').take()).toBe(true);
  });

  it('comes to every workspace, however many of them have a provider that hangs', () => {
    vi.useFakeTimers({ now: 0 });
    const HOLD_MS = 195_000;
    const slots = new OwnProviderSlots(2);
    const slow = Array.from({ length: 6 }, (_, i) => `slow-${String(i)}`);
    const ends = new Map<string, number>();
    let good: number | null = null;
    for (let now = 0; good === null && now < 20 * HOLD_MS; now += OWN_SLOT_WAIT_MS) {
      vi.setSystemTime(now);
      for (const [id, end] of ends) {
        if (now < end) continue;
        slots.free(id);
        ends.delete(id);
      }
      for (const id of slow) if (slots.take(id)) ends.set(id, now + HOLD_MS);
      // Last of all each time, and it came after the others.
      if (now > 0 && slots.take('good')) good = now;
    }
    // Four wait before it at most: three rounds of two, and what the jobs sleep between.
    expect(good).toBeLessThanOrEqual(3 * (HOLD_MS + 2 * OWN_SLOT_WAIT_MS));
  });
});

describe('the limits of a workspace with an own provider', () => {
  /** The shared day is spent; only the own gate is open. */
  const peek = vi.fn((key: string) =>
    Promise.resolve(
      key === OWN_KEY
        ? { allowed: true as const }
        : { allowed: false as const, reason: 'day' as const, retryInMs: 1_000 },
    ),
  );
  const ask = (settings: OwnProviderFacts | null) =>
    spentDayRefusal({ peek }, chatGateOf('ws-1', settings), AI_PRIORITY.INTERACTIVE, 1);

  it('a spent shared day refuses others only', async () => {
    expect(await ask(own)).toBeNull();
    expect((await ask(null))?.getStatus()).toBe(429);
  });

  it('its token budget is the one its owner set, without a number of requests', async () => {
    const reserve = vi.fn<AiTokenBudget['reserve']>().mockResolvedValue({ allowed: true });
    const settings = settingsStub({
      'ai.token_budgets': { perUserPerDay: 30_000, perWorkspacePerDay: 1 },
      'ai.user_limits': { perUserPerDay: 5, perWorkspacePerDay: 1 },
    });
    const request = { id: 'r', userId: 'u', workspaceId: 'ws-1', kind: 'QA' as const };
    const reserved = async (facts: OwnProviderFacts | null) => {
      await dailyRefusal({ reserve } as never, settings, request, chatGateOf('ws-1', facts));
      return reserve.mock.lastCall!;
    };

    const [reservation, tokens, requests] = await reserved(own);
    expect(reservation.own).toBe(true);
    expect(tokens).toEqual({ perUserPerDay: 30_000, perWorkspacePerDay: 50_000 });
    expect(requests).toEqual({ perUserPerDay: 5, perWorkspacePerDay: null });
    const [sharedReservation, sharedTokens] = await reserved(null);
    expect(sharedReservation.own).toBeUndefined();
    expect(sharedTokens.perWorkspacePerDay).toBe(1);
  });
});

describe('countInDay', () => {
  const request = { id: 'r', userId: 'u', workspaceId: 'ws-1', kind: 'QA' as const };
  const settings = settingsStub({
    'ai.token_budgets': { perUserPerDay: 30_000, perWorkspacePerDay: 1 },
    'ai.user_limits': { perUserPerDay: 5, perWorkspacePerDay: 2 },
  });
  const isRunning = () => Promise.resolve(true);

  it('asks for a place with the limits of that day, and says what was spent before', async () => {
    const budget = new AiTokenBudgetStub();
    await countInDay(budget, settings, request, own, 40, isRunning);
    await countInDay(budget, settings, request, null, 0, isRunning);

    const tokens = reserveTokensOf('QA');
    const rest = { id: 'r', userId: 'u', workspaceId: 'ws-1', tokens, perUserPerDay: 30_000 };
    expect(budget.moved).toEqual([
      { ...rest, own: true, perWorkspacePerDay: 50_000, spent: 40 },
      { ...rest, perWorkspacePerDay: 1, spent: 0 },
    ]);
    expect(budget.requestLimits).toEqual([
      { perUserPerDay: 5, perWorkspacePerDay: null },
      { perUserPerDay: 5, perWorkspacePerDay: 2 },
    ]);
  });

  it.each([
    ['USER', 'TOKENS', 'ai.token_budget_exhausted'],
    ['WORKSPACE', 'TOKENS', 'ai.workspace_token_budget_exhausted'],
    ['USER', 'REQUESTS', 'ai.daily_requests_exhausted'],
    ['WORKSPACE', 'REQUESTS', 'ai.workspace_daily_requests_exhausted'],
  ] as const)('says whose day is full: %s, %s', async (spent, limit, code) => {
    const budget = new AiTokenBudgetStub();
    budget.moveDecision = { allowed: false, spent, limit, retryAfterMs: 1, resetAt: 1 };

    const full = countInDay(budget, settings, request, null, 0, isRunning);

    await expect(full).rejects.toBeInstanceOf(AiDayFullError);
    await expect(full).rejects.toMatchObject({ code });
  });
});

describe('the place of a request that waits for an own provider', () => {
  const place = (decision: object) => {
    const estimateWaitMs = vi.fn();
    const rest = vi.fn().mockResolvedValue(1e9);
    const answer = queuePlace(
      { queuePosition: () => Promise.resolve(1) } as never,
      { estimateWaitMs, peek: () => Promise.resolve(decision) } as never,
      {
        workspaceId: 'ws-1',
        priority: AI_PRIORITY.USER_ACTION,
        workspace: { aiSettings: own },
      } as AiRequestRow,
      rest,
    );
    return { answer, estimateWaitMs, rest };
  };

  it('has no time while its gate is open, and never that of the shared models', async () => {
    const { answer, estimateWaitMs, rest } = place({ allowed: true });
    expect(await answer).toEqual({ position: 1 });
    expect(estimateWaitMs).not.toHaveBeenCalled();
    expect(rest).not.toHaveBeenCalled();
  });

  it('has the time of its own pause', async () => {
    const closed = { allowed: false, reason: 'cooldown', retryInMs: 4_000 };
    expect(await place(closed).answer).toEqual({ position: 1, etaMs: 4_000 });
  });
});

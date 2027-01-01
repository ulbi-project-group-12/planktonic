// UL-950: where the requests of a workspace with its own AI provider wait, and which limits it has.
import { describe, expect, it, vi } from 'vitest';
import { settingsStub } from '../../core/settings/settings.testing.js';
import { chatGateOf, type OwnProviderFacts, OwnProviderSlots } from './ai-chat-gate.js';
import { AI_PRIORITY } from './ai-priority.js';
import { dailyRefusal, spentDayRefusal } from './ai-request-limits.js';
import { queuePlace } from './ai-request-view.js';
import type { AiRequestRow } from './ai-requests.repository.js';
import type { AiTokenBudget } from './ai-token-budget.js';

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

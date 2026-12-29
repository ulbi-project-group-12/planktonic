// UL-386: the budget without Redis, and when a request may be settled. The scripts run on a real
// Redis in test/integration/ai-token-budget.int-spec.ts.
import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiStatus } from '@app/contracts';
import { AiTokenBudget, AiTokenBudgetUnavailableError } from './ai-token-budget.js';
import { AiTokenBudgetStub } from './ai-token-budget.testing.js';

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('AiTokenBudget without Redis', () => {
  it('refuses to guess what is left, and never fails a request that has ended', async () => {
    const budget = new AiTokenBudget('redis://127.0.0.1:1');

    await expect(
      budget.reserve(
        { id: 'r', userId: 'u', workspaceId: 'w', tokens: 1 },
        { perUserPerDay: null, perWorkspacePerDay: null },
        { perUserPerDay: 50, perWorkspacePerDay: 500 },
      ),
    ).rejects.toBeInstanceOf(AiTokenBudgetUnavailableError);

    vi.mocked(Logger.prototype.warn).mockClear();
    expect(await budget.keep('r')).toBe(false);
    await budget.settle('r', 5);
    await budget.release('s');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('the reservation r'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('the reservation s'));
    budget.onApplicationShutdown();
  });
});

describe('AiTokenBudget.settleRequest', () => {
  it.each([
    ['QUEUED', []],
    ['RUNNING', []],
    ['DONE', ['settle r 15']],
    ['ERROR', ['settle r 15']],
    ['CANCELLED', ['settle r 15']],
  ] as [AiStatus, string[]][])('of a %s request', async (status, calls) => {
    const budget = new AiTokenBudgetStub();
    const row = { status, tokensIn: 10, tokensOut: 5 };
    await budget.settleRequest({ findSpent: () => Promise.resolve(row) }, 'r');
    expect(budget.calls).toEqual(calls);
  });

  it('leaves the reservation when the row is gone or cannot be read', async () => {
    const budget = new AiTokenBudgetStub();
    await budget.settleRequest({ findSpent: () => Promise.resolve(null) }, 'r');
    await budget.settleRequest({ findSpent: () => Promise.reject(new Error('away')) }, 'r');
    expect(budget.calls).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

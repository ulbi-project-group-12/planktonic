// UL-869: the time told to the author of a waiting request. The breakers behind it on a real Redis:
// test/integration/ai-model-chain.int-spec.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiModelBreaker } from './ai-model-breaker.js';
import type { AiModelChainRepository } from './ai-model-chain.repository.js';
import { AiModelRest } from './ai-model-rest.js';
import { AI_PRIORITY, AI_QUEUE_MAX_WAIT_MS } from './ai-priority.js';
import { queuePlace } from './ai-request-view.js';
import type { AiRequestRow, AiRequestsRepository } from './ai-requests.repository.js';
import type { ProviderGate } from './provider-gate.js';

const MINUTE = 60_000;

function place(
  estimate: number | undefined,
  atLeastMs: () => Promise<number>,
  row: Partial<AiRequestRow> = { priority: AI_PRIORITY.USER_ACTION },
) {
  return queuePlace(
    { queuePosition: () => Promise.resolve(2) } as unknown as AiRequestsRepository,
    { estimateWaitMs: () => Promise.resolve(estimate) } as unknown as ProviderGate,
    row as AiRequestRow,
    atLeastMs,
  );
}

describe('queuePlace', () => {
  it.each([
    ['the models rest longer', MINUTE, 30 * MINUTE, 30 * MINUTE],
    ['the line is longer', 5 * MINUTE, MINUTE, 5 * MINUTE],
    ['no model rests', MINUTE, 0, MINUTE],
  ])('tells the longer wait: %s', async (_name, estimate, rest, etaMs) => {
    expect(await place(estimate, () => Promise.resolve(rest))).toEqual({ position: 2, etaMs });
  });

  it('keeps the estimate of the gate when the other wait cannot be read', async () => {
    const away = () => Promise.reject(new Error('away'));
    expect(await place(MINUTE, away)).toEqual({ position: 2, etaMs: MINUTE });
  });

  it('tells no time without an estimate, and asks for no other', async () => {
    const rest = vi.fn().mockResolvedValue(MINUTE);
    expect(await place(undefined, rest)).toEqual({ position: 2 });
    expect(rest).not.toHaveBeenCalled();
  });
});

describe('queuePlace of an interactive request', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['the models rest longer than it may wait', MINUTE, 30 * MINUTE, 3 * MINUTE, 7 * MINUTE],
    ['the gate is closed for longer', 60 * MINUTE, 0, 3 * MINUTE, 7 * MINUTE],
    ['the wait ends before its limit', MINUTE, 5 * MINUTE, 3 * MINUTE, 5 * MINUTE],
    ['a retry past the limit', MINUTE, 0, AI_QUEUE_MAX_WAIT_MS + MINUTE, 0],
  ])('tells no more than its limit leaves: %s', async (_name, estimate, rest, waited, etaMs) => {
    vi.useFakeTimers({ now: Date.parse('2027-01-01T12:00:00Z') });
    const row = { priority: AI_PRIORITY.INTERACTIVE, createdAt: new Date(Date.now() - waited) };

    expect(await place(estimate, () => Promise.resolve(rest), row)).toEqual({ position: 2, etaMs });
  });
});

describe('AiModelRest', () => {
  const models = [{ provider: 'openrouter', modelId: 'vendor/one:free' }];
  const rest = (list: () => Promise<unknown>, restOf: () => Promise<number | undefined>) =>
    new AiModelRest(
      { switchedOn: list } as unknown as AiModelChainRepository,
      { restOf } as unknown as AiModelBreaker,
    ).leftMs();

  it('is what the breakers of the switched-on models say', async () => {
    const restOf = vi.fn().mockResolvedValue(MINUTE);
    expect(await rest(() => Promise.resolve(models), restOf)).toBe(MINUTE);
    expect(restOf).toHaveBeenCalledWith(models);
  });

  it('is nothing with no model switched on, without Redis and without the database', async () => {
    const restOf = vi.fn().mockResolvedValue(undefined);
    expect(await rest(() => Promise.resolve([]), restOf)).toBe(0);
    expect(restOf).not.toHaveBeenCalled();
    expect(await rest(() => Promise.resolve(models), restOf)).toBe(0);
    expect(await rest(() => Promise.reject(new Error('away')), restOf)).toBe(0);
  });
});

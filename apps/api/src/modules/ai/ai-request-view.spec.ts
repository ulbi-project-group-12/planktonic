// UL-869: the time told to the author of a waiting request. The breakers behind it on a real Redis:
// test/integration/ai-model-chain.int-spec.ts.
import { describe, expect, it, vi } from 'vitest';
import type { AiModelBreaker } from './ai-model-breaker.js';
import type { AiModelChainRepository } from './ai-model-chain.repository.js';
import { AiModelRest } from './ai-model-rest.js';
import { queuePlace } from './ai-request-view.js';
import type { AiRequestRow, AiRequestsRepository } from './ai-requests.repository.js';
import type { ProviderGate } from './provider-gate.js';

const MINUTE = 60_000;

function place(estimate: number | undefined, atLeastMs: () => Promise<number>) {
  return queuePlace(
    { queuePosition: () => Promise.resolve(2) } as unknown as AiRequestsRepository,
    { estimateWaitMs: () => Promise.resolve(estimate) } as unknown as ProviderGate,
    { priority: 1 } as AiRequestRow,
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

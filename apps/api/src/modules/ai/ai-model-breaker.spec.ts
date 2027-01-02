// UL-548: the open times and the breaker without Redis. Its scripts run on a real Redis in
// test/integration/ai-model-chain.int-spec.ts.
import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { settingsStub } from '../../core/settings/settings.testing.js';
import {
  AiModelBreaker,
  BREAKER_MAX_OPEN_MS,
  BREAKER_MAX_UPSTREAM_OPEN_MS,
  openTimes,
} from './ai-model-breaker.js';

const MINUTE = 60_000;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('openTimes', () => {
  it('doubles up to the cap', () => {
    expect(openTimes(MINUTE, BREAKER_MAX_OPEN_MS)).toEqual(
      [1, 2, 4, 8, 15].map((minutes) => minutes * MINUTE),
    );
    expect(openTimes(MINUTE, BREAKER_MAX_UPSTREAM_OPEN_MS).at(-1)).toBe(30 * MINUTE);
  });

  it('never passes the cap, and is whole milliseconds for Redis', () => {
    expect(openTimes(60 * MINUTE, 30 * MINUTE)).toEqual([30 * MINUTE]);
    expect(openTimes(30 * MINUTE, 30 * MINUTE)).toEqual([30 * MINUTE]);
    expect(openTimes(0.4, 5)).toEqual([1, 2, 4, 5]);
  });
});

describe('AiModelBreaker without Redis', () => {
  it('lets the model through, records nothing and says so once', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const breaker = new AiModelBreaker('redis://127.0.0.1:1', settingsStub());
    const model = { provider: 'openrouter', modelId: 'vendor/one:free' };

    const pass = await breaker.enter(model);

    expect(pass).toEqual({ state: 'unknown' });
    expect(await breaker.failed(model, pass, { upstream: true })).toBe('unknown');
    expect(await breaker.succeeded(model, pass)).toBe('unknown');
    await breaker.release(model, pass);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await breaker.nextFreeIn([model])).toBeUndefined();
    expect(await breaker.restOf([model])).toBeUndefined();
    expect(await breaker.read([model, model])).toEqual(
      Array.from({ length: 2 }, () => ({ state: 'unknown', cause: null, leftMs: null })),
    );
    expect(await breaker.read([])).toEqual([]);
    expect(await breaker.set(model, 'open', false)).toBe('unknown');
  });
});

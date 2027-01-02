// UL-539: the pure parts of the provider gate, and what it does without Redis. The windows
// themselves run in test/integration/ai-provider-gate.int-spec.ts.
import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settingsStub } from '../../core/settings/settings.testing.js';
import { AI_PRIORITY } from './ai-priority.js';
import {
  AI_DAY_PAUSE_MS,
  backoffMs,
  hungPauseMs,
  gateLimits,
  isRaised,
  parseRetryAfter,
  ProviderGate,
  ProviderGateUnavailableError,
} from './provider-gate.js';

const DEFAULTS = { rpm: 20, rpd: 1000, backgroundShare: 0.3 };

describe('gateLimits', () => {
  it('gives background and bulk jobs a share of the minute and of the day', () => {
    for (const priority of [AI_PRIORITY.BACKGROUND, AI_PRIORITY.BULK]) {
      expect(gateLimits(DEFAULTS, priority)).toEqual({
        background: true,
        rpm: 20,
        rpd: 1000,
        backgroundRpm: 6,
        backgroundRpd: 800,
      });
    }
    for (const priority of [AI_PRIORITY.INTERACTIVE, AI_PRIORITY.USER_ACTION]) {
      expect(gateLimits(DEFAULTS, priority).background).toBe(false);
    }
  });

  it('leaves a small limit one background call, and none when the share is zero', () => {
    const small = { rpm: 2, rpd: 1, backgroundShare: 0.3 };
    expect(gateLimits(small, AI_PRIORITY.BACKGROUND)).toMatchObject({
      backgroundRpm: 1,
      backgroundRpd: 1,
    });
    expect(gateLimits({ ...DEFAULTS, backgroundShare: 0 }, AI_PRIORITY.BULK).backgroundRpm).toBe(0);
  });
});

describe('isRaised', () => {
  it.each([
    ['more per minute', { rpm: 21 }, true],
    ['more per day', { rpd: 1001 }, true],
    ['a larger background share', { backgroundShare: 0.5 }, true],
    ['one up and one down', { rpm: 10, rpd: 2000 }, true],
    ['the same', {}, false],
    ['less of everything', { rpm: 19, rpd: 999, backgroundShare: 0.1 }, false],
  ])('%s', (_name, change, raised) => {
    expect(isRaised(DEFAULTS, { ...DEFAULTS, ...change })).toBe(raised);
  });
});

describe('ProviderGate.turnMs', () => {
  const gate = new ProviderGate(
    'redis://127.0.0.1:1',
    settingsStub({ 'ai.shared_limits': { rpm: 20, rpd: 1000, backgroundShare: 0.3 } }),
  );
  const { INTERACTIVE, BACKGROUND } = AI_PRIORITY;

  it.each([
    [INTERACTIVE, 1, 0],
    [INTERACTIVE, 5, 0],
    [INTERACTIVE, 20, 0],
    [INTERACTIVE, 21, 1],
    [INTERACTIVE, 25, 1],
    [INTERACTIVE, 200, 9],
    // 6 of the 20.
    [BACKGROUND, 6, 0],
    [BACKGROUND, 7, 1],
    // The calls left now are more than those before it.
    [INTERACTIVE, -3, 0],
  ])('priority %i at place %i waits %i windows more', (priority, place, windows) => {
    const ms = gate.turnMs(priority, place);
    expect(Math.floor(ms / 60_000)).toBe(windows);
    expect(ms % 60_000).toBeLessThan(250);
  });

  it('wakes those of one window in their order', () => {
    const times = Array.from({ length: 40 }, (_, i) => gate.turnMs(INTERACTIVE, i + 1));
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it('lets a job without any share sleep long', () => {
    const none = new ProviderGate(
      'redis://127.0.0.1:1',
      settingsStub({ 'ai.shared_limits': { ...DEFAULTS, backgroundShare: 0 } }),
    );
    expect(none.turnMs(BACKGROUND, 1)).toBe(600_000);
  });
});

describe('parseRetryAfter', () => {
  const now = Date.parse('2026-12-21T12:00:00Z');

  it.each([
    ['2', 2000],
    ['0.5', 500],
    ['Mon, 21 Dec 2026 12:00:30 GMT', 30_000],
    ['999999', 86_400_000],
  ])('reads %s', (value, expected) => {
    expect(parseRetryAfter(value, now)).toBe(expected);
  });

  it.each([null, undefined, '', 'soon', '0', '-5', 'Mon, 21 Dec 2026 11:59:00 GMT'])(
    'names no wait for %s',
    (value) => {
      expect(parseRetryAfter(value, now)).toBeUndefined();
    },
  );
});

describe('backoffMs', () => {
  it('doubles the ceiling from 1 s and stops at 60 s', () => {
    const full = () => 1;
    expect([1, 2, 3, 7, 30].map((step) => backoffMs(step, full))).toEqual([
      1000, 2000, 4000, 60_000, 60_000,
    ]);
    expect(backoffMs(3, () => 0.5)).toBe(2000);
    expect(backoffMs(3, () => 0)).toBe(1);
  });
});

describe('hungPauseMs', () => {
  it('doubles from 30 s and never gets so long that it would spend the day', () => {
    expect([1, 2, 3, 4, 5, 30].map(hungPauseMs)).toEqual([
      30_000, 60_000, 120_000, 240_000, 240_000, 240_000,
    ]);
    expect(hungPauseMs(1_000)).toBeLessThan(AI_DAY_PAUSE_MS);
  });
});

describe('ProviderGate without Redis', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lets nothing be sent, gives no estimate and still names a pause', async () => {
    const gate = new ProviderGate('redis://127.0.0.1:1', settingsStub());
    try {
      await expect(gate.acquire('chat:shared', 1)).rejects.toBeInstanceOf(
        ProviderGateUnavailableError,
      );
      await expect(gate.estimateWaitMs('chat:shared', 1, 3)).resolves.toBeUndefined();
      await expect(gate.throttled('chat:shared', 5000)).resolves.toBe(5000);
      await expect(gate.succeeded('chat:shared')).resolves.toBeUndefined();
    } finally {
      gate.onApplicationShutdown();
    }
  });

  it('keeps an answer whose usage it could not correct (UL-387)', async () => {
    const gate = new ProviderGate('redis://127.0.0.1:1', settingsStub());
    try {
      await expect(gate.settle('embed:shared', 20, 5)).resolves.toBeUndefined();
    } finally {
      gate.onApplicationShutdown();
    }
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses the cost %s (UL-387)', async (cost) => {
    const gate = new ProviderGate('redis://127.0.0.1:1', settingsStub());

    await expect(gate.acquire('embed:shared', 20, { cost })).rejects.toBeInstanceOf(RangeError);
  });
});

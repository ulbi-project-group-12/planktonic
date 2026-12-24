import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerWithRetry } from './register-with-retry.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const down = new Error('Redis is down');

describe('registerWithRetry', () => {
  it('registers once when the first attempt succeeds', async () => {
    const register = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn();
    registerWithRetry(register, onError);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(register).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it('waits longer after each failure, up to 30 s, and stops after a success', async () => {
    const startedAt = Date.now();
    const attempts: number[] = [];
    const register = vi.fn(() => {
      attempts.push((Date.now() - startedAt) / 1_000);
      return attempts.length <= 7 ? Promise.reject(down) : Promise.resolve();
    });
    const onError = vi.fn();
    registerWithRetry(register, onError);

    await vi.advanceTimersByTimeAsync(300_000);
    expect(attempts).toEqual([0, 1, 3, 7, 15, 31, 61, 91]);
    expect(onError).toHaveBeenCalledTimes(7);
    expect(onError).toHaveBeenCalledWith(down);
  });

  it('ends the waiting retry when it is stopped', async () => {
    const register = vi.fn().mockRejectedValue(down);
    const stop = registerWithRetry(register, vi.fn());
    await vi.advanceTimersByTimeAsync(0);

    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(register).toHaveBeenCalledOnce();
  });

  it('neither reports nor retries an attempt that fails after the stop', async () => {
    let fail: (error: Error) => void = () => undefined;
    const register = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    );
    const onError = vi.fn();
    const stop = registerWithRetry(register, onError);

    stop();
    fail(down);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(register).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });
});

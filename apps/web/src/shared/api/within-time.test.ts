import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RequestTimeoutError } from './http-client';
import { withinTime } from './within-time';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it('ends the wait and aborts the request, whatever it waits for', async () => {
  let signal: AbortSignal | undefined;
  const waiting = withinTime(1_000, (given) => {
    signal = given;
    return new Promise(() => undefined);
  }).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(999);
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await waiting).toBeInstanceOf(RequestTimeoutError);
  expect(signal?.aborted).toBe(true);
});

it('gives the answer that came in time and leaves no timer', async () => {
  await expect(withinTime(1_000, () => Promise.resolve('answer'))).resolves.toBe('answer');
  expect(vi.getTimerCount()).toBe(0);
});

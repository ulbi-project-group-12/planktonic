// Waiting for a condition in integration specs (UL-470). `vi.waitFor` and `expect.poll` give up
// after 1000 ms by default, which a loaded machine (CI, a parallel e2e run) overshoots: specs then
// fail on a slow event, not on a wrong one. Every wait here names its deadline: WAIT below, or an
// explicit one where a spec bounds the time on purpose. A passing wait still returns at once; only
// a failing one runs to the deadline. ESLint refuses a `vi.waitFor` or `expect.poll` without
// options in this folder (eslint.config.js).
import { vi } from 'vitest';

/**
 * The deadline and polling interval of a wait. Under the 15 s `testTimeout` of
 * vitest.integration.config.ts, so a wait that runs out fails with its own message rather than as
 * a timed-out test.
 */
export const WAIT = { timeout: 10_000, interval: 50 } as const;

/**
 * The timeout of an interactive Prisma transaction that holds a lock while the spec waits (with
 * WAIT) for a request to queue on it: longer than the wait, so the wait's error is the one that
 * surfaces, and still under the 15 s `testTimeout`.
 */
export const LOCK_HOLD_TIMEOUT_MS = 14_000;

/** `vi.waitFor` with the WAIT deadline: retries `callback` until it stops throwing. */
export function waitFor<T>(callback: () => T | Promise<T>): Promise<T> {
  return vi.waitFor(callback, WAIT);
}

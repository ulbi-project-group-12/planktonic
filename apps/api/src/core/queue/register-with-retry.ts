const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/**
 * Registers a job scheduler in the background and repeats a failed attempt after 1 s, 2 s, 4 s …
 * at most 30 s, until one succeeds. Without the retry a scheduler that Redis does not have yet
 * stays missing until the worker restarts: ioredis rejects a waiting command after 20 failed reconnects,
 * and Redis itself can refuse one (loading its data, read-only, out of memory).
 *
 * Returns a function that ends the retries; call it in `onModuleDestroy`. Afterwards a failure of
 * the attempt in flight is not reported: the closing connection is what fails it.
 */
export function registerWithRetry(
  register: () => Promise<unknown>,
  onError: (error: unknown) => void,
): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const attempt = (delayMs: number): void => {
    register().catch((error: unknown) => {
      if (stopped) return;
      onError(error);
      timer = setTimeout(() => {
        attempt(Math.min(delayMs * 2, RETRY_MAX_MS));
      }, delayMs);
      // Never what keeps the process alive.
      timer.unref();
    });
  };
  attempt(RETRY_BASE_MS);

  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

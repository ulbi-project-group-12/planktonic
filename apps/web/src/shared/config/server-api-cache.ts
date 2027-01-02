/** Short: a failure must not stick, but a hanging api must not cost every page view the timeout. */
const FAILURE_TTL_MS = 5_000;

/** Where the web server itself reaches the api. */
export function apiOrigin(): string {
  const base = process.env.API_INTERNAL_URL?.trim();
  if (base) return base;
  const p = process.env.API_PORT?.trim();
  return `http://127.0.0.1:${p === undefined || p === '' ? '3001' : p}`;
}

/**
 * A public answer of the api the web server reads for every visitor: kept for `ttlMs`, a failure
 * (`undefined`) for 5 s, one request at a time.
 */
export function cachedAnswer<T>(fetchAnswer: () => Promise<T | undefined>, ttlMs: number) {
  let cached: { value: T | undefined; expiresAt: number } | undefined;
  let pending: Promise<T | undefined> | undefined;
  return {
    load(): Promise<T | undefined> {
      if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value);
      pending ??= fetchAnswer()
        .catch(() => undefined)
        .then((value) => {
          cached = {
            value,
            expiresAt: Date.now() + (value === undefined ? FAILURE_TTL_MS : ttlMs),
          };
          pending = undefined;
          return value;
        });
      return pending;
    },
    /** Tests only. */
    reset(): void {
      cached = undefined;
      pending = undefined;
    },
  };
}

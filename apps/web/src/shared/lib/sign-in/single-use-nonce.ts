/**
 * The api keeps a sign-in nonce (Google, Apple) for ten minutes; a button swaps its nonce well
 * before that, so a page left open never sends the provider an expired one.
 */
export const SIGN_IN_NONCE_MAX_AGE_MS = 8 * 60 * 1000;

export type FetchedNonce<T extends { nonce: string }> = T & { fetchedAt: number };

export interface SingleUseNonceCache<T extends { nonce: string }> {
  /**
   * An unspent, fresh nonce. One is shared by every mount of a button (login ⇄ register, a locale
   * switch, StrictMode's double effect), so page views do not spend the api's per-IP nonce limit;
   * only an attempt (`spend`) or age makes the next call fetch a new one. Concurrent callers share
   * one request; a failed request is not remembered.
   */
  get(now?: () => number): Promise<FetchedNonce<T>>;
  /** The nonce went to the provider with an attempt: the api spends it, so it is never reused. */
  spend(nonce: string): void;
  /** Tests only: forget the shared nonce. */
  reset(): void;
}

export function createSingleUseNonceCache<T extends { nonce: string }>(
  fetchNonce: () => Promise<T>,
  maxAgeMs = SIGN_IN_NONCE_MAX_AGE_MS,
): SingleUseNonceCache<T> {
  let cached: FetchedNonce<T> | undefined;
  let pending: Promise<FetchedNonce<T>> | undefined;
  return {
    get(now = Date.now) {
      if (cached && now() - cached.fetchedAt < maxAgeMs) return Promise.resolve(cached);
      cached = undefined;
      pending ??= fetchNonce()
        .then((answer) => {
          cached = { ...answer, fetchedAt: now() };
          return cached;
        })
        .finally(() => {
          pending = undefined;
        });
      return pending;
    },
    spend(nonce) {
      if (cached?.nonce === nonce) cached = undefined;
    },
    reset() {
      cached = undefined;
      pending = undefined;
    },
  };
}

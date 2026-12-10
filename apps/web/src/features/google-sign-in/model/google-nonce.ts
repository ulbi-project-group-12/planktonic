import { authGoogleNonce } from '@/shared/api';

/**
 * The api keeps a nonce for ten minutes (`NONCE_TTL_MS` in google.service.ts); the button swaps
 * its nonce well before that, so a page left open never sends Google an expired one.
 */
export const GOOGLE_NONCE_MAX_AGE_MS = 8 * 60 * 1000;

export interface GoogleNonce {
  nonce: string;
  webClientId: string | null;
  fetchedAt: number;
}

let cached: GoogleNonce | undefined;
let pending: Promise<GoogleNonce> | undefined;

/**
 * An unspent, fresh nonce. One is shared by every mount of the button (login ⇄ register, a
 * locale switch, StrictMode's double effect), so page views do not spend the per-IP nonce limit;
 * only a sign-in attempt (`spendGoogleNonce`) or age makes the next call fetch a new one.
 */
export function getGoogleNonce(now: () => number = Date.now): Promise<GoogleNonce> {
  if (cached && now() - cached.fetchedAt < GOOGLE_NONCE_MAX_AGE_MS) {
    return Promise.resolve(cached);
  }
  cached = undefined;
  pending ??= authGoogleNonce()
    .then((answer) => {
      cached = { ...answer, fetchedAt: now() };
      return cached;
    })
    .finally(() => {
      pending = undefined;
    });
  return pending;
}

/** The nonce went to Google with an attempt: the api spends it, so it is never reused. */
export function spendGoogleNonce(nonce: string): void {
  if (cached?.nonce === nonce) cached = undefined;
}

/** Tests only: forget the shared nonce. */
export function resetGoogleNonceCache(): void {
  cached = undefined;
  pending = undefined;
}

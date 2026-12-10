import { authGoogleNonce } from '@/shared/api';
import { createSingleUseNonceCache, SIGN_IN_NONCE_MAX_AGE_MS } from '@/shared/lib';

/** How long a fetched Google nonce is used before the button swaps it. */
export const GOOGLE_NONCE_MAX_AGE_MS = SIGN_IN_NONCE_MAX_AGE_MS;

const cache = createSingleUseNonceCache(authGoogleNonce);

/** An unspent, fresh Google nonce, shared across mounts of the button. */
export const getGoogleNonce = (now?: () => number) => cache.get(now);
/** The nonce went to Google with an attempt. */
export const spendGoogleNonce = (nonce: string) => {
  cache.spend(nonce);
};
/** Tests only. */
export const resetGoogleNonceCache = () => {
  cache.reset();
};

import { authAppleNonce } from '@/shared/api';
import { createSingleUseNonceCache } from '@/shared/lib';

const cache = createSingleUseNonceCache(authAppleNonce);

/** An unspent, fresh Apple nonce with the Services ID and its return URL. */
export const getAppleNonce = (now?: () => number) => cache.get(now);
/** The nonce went to Apple with a completed authorization. */
export const spendAppleNonce = (nonce: string) => {
  cache.spend(nonce);
};
/** Tests only. */
export const resetAppleNonceCache = () => {
  cache.reset();
};

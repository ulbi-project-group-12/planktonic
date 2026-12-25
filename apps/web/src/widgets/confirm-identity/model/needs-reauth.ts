import { getApiErrorCode } from '@/shared/api';

/** The api refused a sensitive step until the session confirms its owner (UL-484). */
export function needsReauth(cause: unknown): boolean {
  return getApiErrorCode(cause)?.code === 'auth.reauth_required';
}

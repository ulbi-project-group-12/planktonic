import { EMAIL_VERIFICATION_RESEND_AFTER_SECONDS } from '@app/contracts';
import { z } from 'zod';
import {
  isApiError,
  useAuthConfirmEmailVerification,
  useAuthResendEmailVerification,
} from '@/shared/api';

/**
 * Seconds the api asks to wait before the next resend when it does not name one. `apiFetch`
 * throws only the body, so the pause travels in it, not in a Retry-After header the client
 * could not read.
 */
export const DEFAULT_RESEND_AFTER_SECONDS = EMAIL_VERIFICATION_RESEND_AFTER_SECONDS;

const RetryAfterBody = z.object({ retryAfterSeconds: z.number().positive() });

/** The wait a 429 answers with, or `undefined` when the error is not a resend limit. */
export function getRetryAfterSeconds(error: unknown): number | undefined {
  if (!isApiError(error)) return undefined;
  const parsed = RetryAfterBody.safeParse(error.body);
  return parsed.success ? Math.ceil(parsed.data.retryAfterSeconds) : undefined;
}

export function useConfirmEmail() {
  return useAuthConfirmEmailVerification();
}

export function useResendVerification() {
  return useAuthResendEmailVerification();
}

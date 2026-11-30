import { EmailLinkRateLimitResponseSchema } from '@app/contracts';
import type { useTranslations } from 'next-intl';
import { getApiErrorCode, isApiError } from '@/shared/api';

type AuthT = ReturnType<typeof useTranslations<'auth'>>;

export type EmailLinkFailure =
  | { kind: 'invalid' }
  | { kind: 'rateLimited'; retryAfterSeconds: number }
  | { kind: 'unavailable' }
  | { kind: 'server' }
  | { kind: 'network' };

/** What went wrong with an email-link request, in the terms the screens show. */
export function classifyFailure(error: unknown): EmailLinkFailure {
  if (!isApiError(error)) return { kind: 'network' };
  if (error.status === 429) {
    const limit = EmailLinkRateLimitResponseSchema.safeParse(error.body);
    return {
      kind: 'rateLimited',
      retryAfterSeconds: limit.success ? limit.data.retryAfterSeconds : 60,
    };
  }
  const code = getApiErrorCode(error)?.code;
  if (code === 'auth.email_link_unavailable') return { kind: 'unavailable' };
  if (code === 'auth.email_link_invalid' || error.status === 400) return { kind: 'invalid' };
  return { kind: 'server' };
}

/** "Try again in …" in the largest whole unit: a letter limit can last up to a day. */
export function retryText(t: AuthT, seconds: number): string {
  if (seconds < 60) return t('emailLink.retryIn', { seconds });
  if (seconds < 3600) return t('emailLink.retryInMinutes', { minutes: Math.ceil(seconds / 60) });
  return t('emailLink.retryInHours', { hours: Math.ceil(seconds / 3600) });
}

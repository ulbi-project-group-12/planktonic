import type { ErrorParams } from '@app/contracts';
import { getApiErrorCode, isApiError } from '@/shared/api';

/**
 * Why an upload failed, as the user sees it (UL-272). Who notices each one:
 * - `too_large`, `type`: the browser before any request, or the api (413, 415);
 * - `rate_limited`: the api (429, with the wait; the upload limit itself comes with UL-418);
 * - `expired`: S3 refuses the PUT (403): the signed link ran out or no longer matches;
 * - `network`: no answer at all, from the api or from S3;
 * - `forbidden`: the api refuses the channel (403, 404), e.g. it was archived meanwhile;
 * - `failed`: anything else, from the api (its code is shown) or from S3 (an XML body, never
 *   parsed: only its status matters).
 */
export type UploadFailureReason =
  'too_large' | 'type' | 'rate_limited' | 'expired' | 'network' | 'forbidden' | 'failed';

export interface UploadFailure {
  reason: UploadFailureReason;
  /** The api's code, shown with its translation from the `errors` dictionary when present. */
  code?: string;
  params?: ErrorParams;
  /** For `rate_limited`: when a retry may start, in ms since the epoch. */
  retryAt?: number;
}

/**
 * The one table of the slice: whether "Retry" makes sense for a reason. Size and type never
 * change on a retry, nor does a refused channel: those offer only "Remove".
 */
export const UPLOAD_FAILURES: Record<UploadFailureReason, { retry: boolean }> = {
  too_large: { retry: false },
  type: { retry: false },
  forbidden: { retry: false },
  rate_limited: { retry: true },
  expired: { retry: true },
  network: { retry: true },
  failed: { retry: true },
};

export function canRetry(failure: UploadFailure): boolean {
  return UPLOAD_FAILURES[failure.reason].retry;
}

/** The wait a 429 names: `retryAfterMs` (architecture §4.7) or `retryAfterSeconds`. */
function retryAfterMsOf(body: unknown): number {
  if (typeof body === 'object' && body !== null) {
    const { retryAfterMs, retryAfterSeconds } = body as Record<string, unknown>;
    if (typeof retryAfterMs === 'number' && retryAfterMs > 0) return retryAfterMs;
    if (typeof retryAfterSeconds === 'number' && retryAfterSeconds > 0) {
      return retryAfterSeconds * 1000;
    }
  }
  return 1000;
}

const API_REASONS: Partial<Record<number, UploadFailureReason>> = {
  403: 'forbidden',
  404: 'forbidden',
  413: 'too_large',
  415: 'type',
};

/** An error the api answered: its status picks the reason, its code the text. */
export function apiUploadFailure(error: unknown, now: number = Date.now()): UploadFailure | null {
  if (!isApiError(error)) return null;
  const coded = getApiErrorCode(error);
  const base = { code: coded?.code, params: coded?.params };
  if (error.status === 429) {
    return { ...base, reason: 'rate_limited', retryAt: now + retryAfterMsOf(error.body) };
  }
  return { ...base, reason: API_REASONS[error.status] ?? 'failed' };
}

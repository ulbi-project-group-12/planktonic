import { HttpResponse } from 'msw';
import { RATE_LIMITED_CODE, type RateLimitedResponse, retryAfterSeconds } from '@app/contracts';

/** The refusal of a per-user limit (UL-417), as every limited route of the api answers it. */
export function rateLimited(retryAfterMs: number) {
  return HttpResponse.json(
    {
      statusCode: 429,
      code: RATE_LIMITED_CODE,
      message: 'Too many requests',
      error: 'Too Many Requests',
      retryAfterMs,
    } satisfies RateLimitedResponse,
    { status: 429, headers: { 'Retry-After': String(retryAfterSeconds(retryAfterMs)) } },
  );
}

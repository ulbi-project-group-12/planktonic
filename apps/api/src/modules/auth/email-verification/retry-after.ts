import { HttpException } from '@nestjs/common';
import { EmailVerificationRateLimitResponseSchema } from '@app/contracts';

export interface HeaderResponse {
  setHeader(name: string, value: string): unknown;
}

/**
 * RFC 6585: a 429 of the confirmation letters' limits names the wait in Retry-After too, for
 * clients that do not read the body. Used by the resend and the register routes.
 */
export async function withRetryAfter<T>(
  response: HeaderResponse,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof HttpException && error.getStatus() === 429) {
      const limit = EmailVerificationRateLimitResponseSchema.safeParse(error.getResponse());
      if (limit.success) response.setHeader('Retry-After', String(limit.data.retryAfterSeconds));
    }
    throw error;
  }
}

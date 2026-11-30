import { describe, expect, it } from 'vitest';
import {
  EmailLinkRateLimitResponseSchema,
  EmailLinkRequestSchema,
  EmailLinkVerifyRequestSchema,
} from '../index.js';

const token = 'A'.repeat(42) + '_';

describe('EmailLinkRequestSchema', () => {
  it('trims the address', () => {
    expect(EmailLinkRequestSchema.parse({ email: ' ada@example.com ' })).toEqual({
      email: 'ada@example.com',
    });
  });

  it('rejects something that is not an address', () => {
    expect(EmailLinkRequestSchema.safeParse({ email: 'ada' }).success).toBe(false);
  });
});

describe('EmailLinkVerifyRequestSchema', () => {
  it('accepts a link token', () => {
    expect(EmailLinkVerifyRequestSchema.parse({ token })).toEqual({ token });
  });

  it('accepts an address with a 6-digit code, keeping leading zeros', () => {
    expect(
      EmailLinkVerifyRequestSchema.parse({ email: 'ada@example.com', code: ' 004217 ' }),
    ).toEqual({ email: 'ada@example.com', code: '004217' });
  });

  it.each([
    [{ token: 'short' }],
    [{ token: `${token}=` }],
    [{ email: 'ada@example.com', code: '12345' }],
    [{ email: 'ada@example.com', code: '12345a' }],
    [{ code: '123456' }],
    [{ token, email: 'ada@example.com', code: '123456' }],
    [{}],
  ])('rejects %j', (body) => {
    expect(EmailLinkVerifyRequestSchema.safeParse(body).success).toBe(false);
  });
});

it('describes both rate limits with a wait', () => {
  expect(
    EmailLinkRateLimitResponseSchema.parse({
      statusCode: 429,
      code: 'auth.too_many_email_link_attempts',
      message: 'Too many sign-in attempts',
      retryAfterSeconds: 30,
    }).retryAfterSeconds,
  ).toBe(30);
});

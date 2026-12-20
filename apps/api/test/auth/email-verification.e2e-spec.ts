import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import {
  EMAIL_VERIFICATION_RESEND_AFTER_SECONDS,
  EmailVerificationRateLimitResponseSchema,
} from '@app/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApp } from '../../src/app.setup.js';
import { RateLimiter } from '../../src/core/rate-limit/rate-limiter.js';
import type { RateLimitDecision } from '../../src/core/rate-limit/rate-limit.store.js';
import { AuthModule } from '../../src/modules/auth/auth.module.js';
import { AuthRepository } from '../../src/modules/auth/auth.repository.js';
import { EmailLinkRepository } from '../../src/modules/auth/email-link/email-link.repository.js';
import { EmailVerificationRepository } from '../../src/modules/auth/email-verification/email-verification.repository.js';
import { LoginRepository } from '../../src/modules/auth/login/login.repository.js';
import { RegisterRepository } from '../../src/modules/auth/register/register.repository.js';
import { SessionRepository } from '../../src/modules/auth/session/session.repository.js';
import { GithubOAuthRepository } from '../../src/modules/auth/github/github.repository.js';
import { GoogleAccountRepository } from '../../src/modules/auth/google/google.repository.js';
import { AppleAccountRepository } from '../../src/modules/auth/apple/apple.repository.js';
import { TwoFactorRepository } from '../../src/modules/auth/two-factor/two-factor.repository.js';
import { TwoFactorRecoveryRepository } from '../../src/modules/auth/two-factor/two-factor-recovery.repository.js';
import { PasskeyRepository } from '../../src/modules/auth/passkey/passkey.repository.js';
import { PasswordResetRepository } from '../../src/modules/auth/password-reset/password-reset.repository.js';
import { ReauthRepository } from '../../src/modules/auth/reauth/reauth.repository.js';
import { SettingsTestingModule } from '../../src/core/settings/settings.testing.js';

const accessSecret = 'test-only-access-token-signing-secret';
const refreshSecret = 'test-only-refresh-token-signing-secret';
const userId = '019a8f00-0000-7000-8000-000000000004';
const sessionId = '019a8f00-0000-7000-8000-000000000005';
const token = 'A'.repeat(42) + '_';

const spend = vi.fn<EmailVerificationRepository['spend']>();
const replaceLiveToken = vi.fn<EmailVerificationRepository['replaceLiveToken']>();
const consume = vi.fn<() => Promise<RateLimitDecision>>();
const findSession = vi.fn<SessionRepository['findActiveByIdWithUser']>();

let app: INestApplication | undefined;
let baseUrl: string;
let jwt: JwtService;

beforeAll(async () => {
  jwt = new JwtService({ secret: accessSecret });
  const moduleRef = await Test.createTestingModule({ imports: [AuthModule, SettingsTestingModule] })
    .overrideProvider(ConfigService)
    .useValue({
      // Only the JWT keys exist in this test's env; everything else (mail included) must see
      // `undefined`, or the mail factory would take the refresh secret for a transport name.
      get: (key: string) =>
        key === 'JWT_ACCESS_SECRET'
          ? accessSecret
          : key === 'JWT_REFRESH_SECRET'
            ? refreshSecret
            : undefined,
    })
    .overrideProvider(EmailVerificationRepository)
    .useValue({ spend, replaceLiveToken })
    .overrideProvider(RateLimiter)
    .useValue({ consume })
    .overrideProvider(LoginRepository)
    .useValue({})
    .overrideProvider(RegisterRepository)
    .useValue({})
    .overrideProvider(EmailLinkRepository)
    .useValue({})
    .overrideProvider(AuthRepository)
    .useValue({})
    .overrideProvider(SessionRepository)
    .useValue({ findActiveByIdWithUser: findSession })
    .overrideProvider(GithubOAuthRepository)
    .useValue({})
    .overrideProvider(GoogleAccountRepository)
    .useValue({})
    .overrideProvider(AppleAccountRepository)
    .useValue({})
    .overrideProvider(TwoFactorRepository)
    .useValue({})
    .overrideProvider(TwoFactorRecoveryRepository)
    .useValue({})
    .overrideProvider(ReauthRepository)
    .useValue({})
    .overrideProvider(PasskeyRepository)
    .useValue({})
    .overrideProvider(PasswordResetRepository)
    .useValue({})
    .compile();
  app = configureApp(moduleRef.createNestApplication({ logger: false }));
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
});

beforeEach(() => {
  spend.mockReset().mockResolvedValue({
    outcome: 'spent',
    userId,
    verificationId: '019a8f00-0000-7000-8000-000000000006',
  });
  replaceLiveToken.mockReset().mockResolvedValue();
  consume.mockReset().mockResolvedValue({ allowed: true });
  findSession.mockReset().mockResolvedValue({
    id: sessionId,
    userId,
    browser: null,
    os: null,
    refreshTokenHash: 'hash',
    previousRefreshTokenHash: null,
    refreshRotatedAt: null,
    client: 'WEB' as const,
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(),
    lastUsedAt: new Date(),
    revokedAt: null,
    user: userRow(null),
  });
});

/** The user row the session join carries; `emailVerifiedAt` is the state the test needs. */
function userRow(emailVerifiedAt: Date | null) {
  return {
    id: userId,
    name: 'Ada',
    email: 'ada@example.com',
    tz: 'Europe/Berlin',
    locale: 'en',
    emailVerifiedAt,
    deactivatedAt: null,
    passwordHash: 'hash',
  };
}

afterAll(async () => {
  await app?.close();
});

function confirm(body: unknown) {
  return fetch(`${baseUrl}/api/auth/verify-email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function resend(withAuth = true) {
  return fetch(`${baseUrl}/api/auth/verify-email/resend`, {
    method: 'POST',
    headers: withAuth ? { authorization: `Bearer ${accessToken()}` } : {},
  });
}

function accessToken() {
  return jwt.sign({ sub: userId, sid: sessionId }, { expiresIn: '15m' });
}

describe('POST /api/auth/verify-email', () => {
  it('confirms the address of a live token', async () => {
    const response = await confirm({ token });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'confirmed' });
    expect(spend).toHaveBeenCalledOnce();
    // The repository receives the token's sha256, never the token itself.
    expect(spend.mock.calls[0]?.[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(spend.mock.calls[0]?.[0]).not.toBe(token);
  });

  it('answers 409 for a used token', async () => {
    spend.mockResolvedValue({ outcome: 'used' });

    const response = await confirm({ token });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'auth.email_verification_used' });
  });

  it('answers 410 for an expired, superseded or unknown token', async () => {
    spend.mockResolvedValue({ outcome: 'invalid' });

    const response = await confirm({ token });

    expect(response.status).toBe(410);
    expect(await response.json()).toMatchObject({ code: 'auth.email_verification_invalid' });
  });

  it.each([[{ token: 'short' }], [{}], [{ token, extra: 1 }]])(
    'answers 400 for a malformed body %j',
    async (body) => {
      const response = await confirm(body);

      expect(response.status).toBe(400);
      expect(spend).not.toHaveBeenCalled();
    },
  );
});

describe('POST /api/auth/verify-email/resend', () => {
  it('requires authentication', async () => {
    expect((await resend(false)).status).toBe(401);
    expect(replaceLiveToken).not.toHaveBeenCalled();
  });

  it('answers 202 with the pause and writes a new token for an unconfirmed account', async () => {
    const response = await resend();

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      resendAfterSeconds: EMAIL_VERIFICATION_RESEND_AFTER_SECONDS,
    });
    // The token is written after the answer: flush the fire-and-forget chain.
    await vi.waitFor(() => {
      expect(replaceLiveToken).toHaveBeenCalledOnce();
    });
    expect(replaceLiveToken.mock.calls[0]?.[0].userId).toBe(userId);
    expect(replaceLiveToken.mock.calls[0]?.[0].tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('answers 202 but writes nothing for an account that is already confirmed', async () => {
    findSession.mockResolvedValue({
      id: sessionId,
      userId,
      browser: null,
      os: null,
      refreshTokenHash: 'hash',
      previousRefreshTokenHash: null,
      refreshRotatedAt: null,
      client: 'WEB' as const,
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
      lastUsedAt: new Date(),
      revokedAt: null,
      user: userRow(new Date('2026-01-01T00:00:00Z')),
    });

    const response = await resend();

    expect(response.status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(replaceLiveToken).not.toHaveBeenCalled();
  });

  it('answers 429 with the wait in the body and the Retry-After header', async () => {
    consume.mockResolvedValue({ allowed: false, retryAfterMs: 30_000 });

    const response = await resend();

    expect(response.status).toBe(429);
    expect(EmailVerificationRateLimitResponseSchema.parse(await response.json())).toMatchObject({
      code: 'auth.too_many_email_verification_requests',
      retryAfterSeconds: 30,
    });
    expect(response.headers.get('retry-after')).toBe('30');
    expect(replaceLiveToken).not.toHaveBeenCalled();
  });

  it('still answers the profile to an unconfirmed account (the confirm screen reads it)', async () => {
    const response = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { authorization: `Bearer ${accessToken()}` },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ email: 'ada@example.com', emailVerified: false });
  });
});

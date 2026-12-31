import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import {
  AuthSessionNotFoundResponseSchema,
  AuthSessionsResponseSchema,
  RevokeAuthSessionResponseSchema,
  RevokeOtherAuthSessionsResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApp } from '../../src/app.setup.js';
import { AuthModule } from '../../src/modules/auth/auth.module.js';
import { AuthRepository } from '../../src/modules/auth/auth.repository.js';
import { EmailLinkRepository } from '../../src/modules/auth/email-link/email-link.repository.js';
import { EmailVerificationRepository } from '../../src/modules/auth/email-verification/email-verification.repository.js';
import { LoginAttemptsConnection } from '../../src/modules/auth/login/login-attempts.connection.js';
import { LoginRepository } from '../../src/modules/auth/login/login.repository.js';
import { RegisterRepository } from '../../src/modules/auth/register/register.repository.js';
import { SessionRepository } from '../../src/modules/auth/session/session.repository.js';
import { GithubOAuthRepository } from '../../src/modules/auth/github/github.repository.js';
import { GoogleAccountRepository } from '../../src/modules/auth/google/google.repository.js';
import { AppleAuthClient } from '../../src/modules/auth/apple/apple.client.js';
import { AppleAccountRepository } from '../../src/modules/auth/apple/apple.repository.js';
import { TwoFactorRepository } from '../../src/modules/auth/two-factor/two-factor.repository.js';
import { TwoFactorRecoveryRepository } from '../../src/modules/auth/two-factor/two-factor-recovery.repository.js';
import { PasskeyRepository } from '../../src/modules/auth/passkey/passkey.repository.js';
import { PasswordResetRepository } from '../../src/modules/auth/password-reset/password-reset.repository.js';
import { ReauthRepository } from '../../src/modules/auth/reauth/reauth.repository.js';
import { SettingsTestingModule } from '../../src/core/settings/settings.testing.js';

const accessSecret = 'test-only-access-token-signing-secret';
const userId = '019a8f00-0000-7000-8000-000000000001';
const currentSessionId = '019a8f00-0000-7000-8000-000000000002';
const otherSessionId = '019a8f00-0000-7000-8000-000000000003';
const thirdSessionId = '019a8f00-0000-7000-8000-000000000004';

const profile = {
  id: userId,
  name: 'Ada',
  email: 'ada@example.com',
  tz: 'Europe/Berlin',
  locale: 'en',
  emailVerifiedAt: new Date('2026-12-01T09:00:00.000Z'),
};

const activeCurrentSession = {
  id: currentSessionId,
  userId,
  browser: 'Chrome 131',
  os: 'Windows 10.0',
  refreshTokenHash: 'hash-1',
  previousRefreshTokenHash: null,
  refreshRotatedAt: null,
  client: 'WEB' as const,
  expiresAt: new Date(Date.now() + 60_000),
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  lastUsedAt: new Date('2026-12-02T12:00:00.000Z'),
  revokedAt: null,
};

const findActiveUser = vi.fn<AuthRepository['findActiveById']>();
// The verifier reads the session and its owner in one statement (UL-158).
const findActiveSession = vi.fn<SessionRepository['findActiveByIdWithUser']>();
const findActiveByUserId = vi.fn<SessionRepository['findActiveByUserId']>();
const revokeOwned = vi.fn<SessionRepository['revokeOwned']>();
const revokeOtherOwned = vi.fn<SessionRepository['revokeOtherOwned']>();
const isRevokedOwned = vi.fn<SessionRepository['isRevokedOwned']>();
const findRevokedUnexpiredOwnedIds = vi.fn<SessionRepository['findRevokedUnexpiredOwnedIds']>();

let app: INestApplication | undefined;
let baseUrl: string;
const jwt = new JwtService({ secret: accessSecret });

function signAccess(sid: string = currentSessionId, sub: string = userId): string {
  return jwt.sign({ sub, sid }, { algorithm: 'HS256', expiresIn: '15m' });
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AuthModule, SettingsTestingModule] })
    .overrideProvider(ConfigService)
    .useValue({ get: () => accessSecret })
    .overrideProvider(LoginAttemptsConnection)
    .useValue({})
    .overrideProvider(LoginRepository)
    .useValue({})
    .overrideProvider(EmailLinkRepository)
    .useValue({})
    .overrideProvider(EmailVerificationRepository)
    .useValue({})
    .overrideProvider(RegisterRepository)
    .useValue({})
    .overrideProvider(AuthRepository)
    .useValue({ findActiveById: findActiveUser })
    .overrideProvider(SessionRepository)
    .useValue({
      findActiveByIdWithUser: findActiveSession,
      findActiveByUserId,
      revokeOwned,
      revokeOtherOwned,
      isRevokedOwned,
      findRevokedUnexpiredOwnedIds,
    })
    .overrideProvider(GithubOAuthRepository)
    .useValue({})
    .overrideProvider(GoogleAccountRepository)
    .useValue({})
    .overrideProvider(AppleAccountRepository)
    .useValue({})
    // The config fake answers every other key with a secret, which is no Apple private key.
    .overrideProvider(AppleAuthClient)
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
  findActiveUser.mockReset().mockResolvedValue(profile);
  findActiveSession.mockReset().mockResolvedValue({
    ...activeCurrentSession,
    user: {
      ...profile,
      passwordHash: '$argon2id$test',
      deactivatedAt: null,
    },
  });
  findActiveByUserId.mockReset();
  revokeOwned.mockReset();
  revokeOtherOwned.mockReset();
  isRevokedOwned.mockReset().mockResolvedValue(false);
  findRevokedUnexpiredOwnedIds.mockReset().mockResolvedValue([]);
});

afterAll(async () => {
  await app?.close();
});

describe('Account sessions endpoints (/api/auth/sessions)', () => {
  it('rejects unauthenticated requests with 401', async () => {
    const response = await fetch(`${baseUrl}/api/auth/sessions`);
    expect(response.status).toBe(401);
  });

  it('lists active sessions of the caller and marks the current device', async () => {
    findActiveByUserId.mockResolvedValue([
      {
        id: currentSessionId,
        browser: 'Chrome 131',
        os: 'Windows 10.0',
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        lastUsedAt: new Date('2026-12-02T12:00:00.000Z'),
      },
      {
        id: otherSessionId,
        browser: 'Firefox 132',
        os: 'Linux',
        createdAt: new Date('2026-12-01T08:00:00.000Z'),
        lastUsedAt: new Date('2026-12-01T09:00:00.000Z'),
      },
    ]);

    const response = await fetch(`${baseUrl}/api/auth/sessions`, {
      headers: { authorization: `Bearer ${signAccess()}` },
    });

    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    const parsed = AuthSessionsResponseSchema.parse(body);
    expect(body).toEqual(parsed);
    expect(parsed).toEqual([
      {
        id: currentSessionId,
        browser: 'Chrome 131',
        os: 'Windows 10.0',
        signedInAt: '2026-12-01T10:00:00.000Z',
        lastActiveAt: '2026-12-02T12:00:00.000Z',
        isCurrent: true,
      },
      {
        id: otherSessionId,
        browser: 'Firefox 132',
        os: 'Linux',
        signedInAt: '2026-12-01T08:00:00.000Z',
        lastActiveAt: '2026-12-01T09:00:00.000Z',
        isCurrent: false,
      },
    ]);
  });

  it('revokes another session of the caller', async () => {
    revokeOwned.mockResolvedValue({ count: 1 });

    const revokeRes = await fetch(`${baseUrl}/api/auth/sessions/${otherSessionId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${signAccess(currentSessionId)}` },
    });

    expect(revokeRes.status).toBe(200);
    const body: unknown = await revokeRes.json();
    expect(body).toEqual(RevokeAuthSessionResponseSchema.parse(body));
    expect(revokeOwned).toHaveBeenCalledExactlyOnceWith(
      otherSessionId,
      userId,
      expect.any(Date),
      expect.any(Function),
    );
  });

  it('returns 404 auth.session_not_found when revoking a non-existent or foreign session', async () => {
    revokeOwned.mockResolvedValue({ count: 0 });

    const response = await fetch(`${baseUrl}/api/auth/sessions/${otherSessionId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${signAccess()}` },
    });

    expect(response.status).toBe(404);
    const body: unknown = await response.json();
    const parsed = AuthSessionNotFoundResponseSchema.parse(body);
    expect(parsed.code).toBe('auth.session_not_found');
  });

  it('refuses revoking the current session and validates UUID params', async () => {
    const currentRes = await fetch(`${baseUrl}/api/auth/sessions/${currentSessionId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${signAccess(currentSessionId)}` },
    });
    expect(currentRes.status).toBe(400);
    expect(await currentRes.json()).toMatchObject({ statusCode: 400, code: 'request.invalid' });
    const upperRes = await fetch(`${baseUrl}/api/auth/sessions/${currentSessionId.toUpperCase()}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${signAccess(currentSessionId)}` },
    });
    expect(upperRes.status).toBe(400);
    expect(revokeOwned).not.toHaveBeenCalled();

    const invalidUuidRes = await fetch(`${baseUrl}/api/auth/sessions/not-a-uuid`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${signAccess(currentSessionId)}` },
    });
    expect(invalidUuidRes.status).toBe(400);
    ValidationErrorResponse.parse(await invalidUuidRes.json());
  });

  it('revokes all other active sessions while keeping the current session active', async () => {
    revokeOtherOwned.mockResolvedValue([otherSessionId, thirdSessionId]);

    const response = await fetch(`${baseUrl}/api/auth/sessions`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${signAccess(currentSessionId)}` },
    });

    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toEqual(RevokeOtherAuthSessionsResponseSchema.parse(body));
    expect(body).toEqual({ revokedCount: 2 });
    expect(revokeOtherOwned).toHaveBeenCalledExactlyOnceWith(
      userId,
      currentSessionId,
      expect.any(Date),
      expect.any(Function),
    );

    // Current session still works
    findActiveByUserId.mockResolvedValue([]);
    const meSessionsRes = await fetch(`${baseUrl}/api/auth/sessions`, {
      headers: { authorization: `Bearer ${signAccess(currentSessionId)}` },
    });
    expect(meSessionsRes.status).toBe(200);
  });
});

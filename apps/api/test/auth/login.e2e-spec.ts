import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { LoginResponseSchema, ValidationErrorResponse } from '@app/contracts';
import { hash } from 'argon2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApp } from '../../src/app.setup.js';
import { trustProxyFor } from '../../src/core/http/trusted-proxies.js';
import { AuthModule } from '../../src/modules/auth/auth.module.js';
import { AuthRepository } from '../../src/modules/auth/auth.repository.js';
import { LoginAttemptsConnection } from '../../src/modules/auth/login/login-attempts.connection.js';
import type { LoginAttemptsStore } from '../../src/modules/auth/login/login-attempts.store.js';
import { LoginRepository } from '../../src/modules/auth/login/login.repository.js';
import { RegisterRepository } from '../../src/modules/auth/register/register.repository.js';
import { SessionRepository } from '../../src/modules/auth/session/session.repository.js';
import { EmailLinkRepository } from '../../src/modules/auth/email-link/email-link.repository.js';
import { EmailVerificationRepository } from '../../src/modules/auth/email-verification/email-verification.repository.js';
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
const refreshSecret = 'test-only-refresh-token-signing-secret';
const request = { email: 'ada@example.com', password: ' example-passphrase ' };
const userId = '019a8f00-0000-7000-8000-000000000004';
const findByEmail = vi.fn<LoginRepository['findByEmail']>();

const attempts = {
  begin: vi.fn<LoginAttemptsStore['begin']>(),
  finish: vi.fn<LoginAttemptsStore['finish']>(),
};
const createSession = vi.fn<() => Promise<boolean>>();
let app: INestApplication | undefined;
let baseUrl: string;
// The server chain (UL-476): this test client is the stack's Traefik (loopback), the edge sits on
// a Docker network, and 162.158.0.0/15 is one of Cloudflare's ranges.
let proxiedApp: INestApplication | undefined;
let proxiedUrl: string;
let passwordHash: string;

beforeAll(async () => {
  passwordHash = await hash(request.password);
  const moduleRef = await Test.createTestingModule({ imports: [AuthModule, SettingsTestingModule] })
    .overrideProvider(ConfigService)
    .useValue({
      get: (key: 'JWT_ACCESS_SECRET' | 'JWT_REFRESH_SECRET') =>
        key === 'JWT_ACCESS_SECRET' ? accessSecret : refreshSecret,
    })
    .overrideProvider(LoginAttemptsConnection)
    .useValue({
      run: (operation: (store: typeof attempts) => Promise<unknown>) => operation(attempts),
    })
    .overrideProvider(LoginRepository)
    .useValue({ findByEmail })
    .overrideProvider(SessionRepository)
    .useValue({ createIfPasswordUnchanged: createSession })
    .overrideProvider(EmailLinkRepository)
    .useValue({})
    .overrideProvider(EmailVerificationRepository)
    .useValue({})
    .overrideProvider(RegisterRepository)
    .useValue({})
    .overrideProvider(AuthRepository)
    .useValue({})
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
  proxiedApp = configureApp(
    moduleRef.createNestApplication({ logger: false }),
    trustProxyFor({
      API_TRUSTED_PROXIES: 'loopback,uniquelocal,162.158.0.0/15',
      API_TRUSTED_PROXY_HOPS: 3,
    }),
  );
  await proxiedApp.listen(0, '127.0.0.1');
  proxiedUrl = await proxiedApp.getUrl();
});

beforeEach(() => {
  findByEmail.mockReset();
  createSession.mockReset().mockResolvedValue(true);
  attempts.begin.mockReset().mockResolvedValue({ id: 'reservation' });
  attempts.finish.mockReset().mockResolvedValue(undefined);
});

afterAll(async () => {
  await app?.close();
  await proxiedApp?.close();
});

function login(body: unknown) {
  return fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/auth/login', () => {
  it('returns the wait in seconds with HTTP 429 before checking the credentials', async () => {
    attempts.begin.mockResolvedValue({ retryAfterMs: 1500 });

    const response = await login(request);

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('2');
    expect(await response.json()).toEqual({
      statusCode: 429,
      code: 'auth.too_many_login_attempts',
      message: 'Too many login attempts',
      retryAfterSeconds: 2,
    });
    expect(findByEmail).not.toHaveBeenCalled();
    expect(attempts.finish).not.toHaveBeenCalled();
  });

  it('returns a signed access token and an httpOnly refresh cookie', async () => {
    findByEmail.mockResolvedValue({
      id: userId,
      passwordHash,
      totpEnabledAt: null,
      deactivatedAt: null,
    });

    const response = await login({ ...request, email: ` ${request.email} ` });

    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    const payload = LoginResponseSchema.parse(body);
    expect(body).toEqual(payload);
    const jwt = new JwtService();
    const claims = jwt.verify<{ iat: number; exp: number; sid: string }>(payload.accessToken, {
      secret: accessSecret,
      algorithms: ['HS256'],
    });
    expect(claims).toMatchObject({ sub: userId });
    expect(claims.sid).toBeTypeOf('string');
    expect(claims.exp - claims.iat).toBe(15 * 60);
    expect(findByEmail).toHaveBeenCalledWith(request.email);
    // No Accept-Language: an account without a saved language gets the default with the session.
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ userId }),
      expect.stringMatching(/^\$argon2id\$/),
      'en',
      null,
    );

    const setCookie = response.headers.get('set-cookie');
    expect(setCookie).toBeTruthy();
    expect(setCookie).toMatch(/refresh_token=/);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(setCookie).toMatch(/Path=\/api\/auth/);
  });

  it('uses the same 401 response for an unknown email and a wrong password', async () => {
    findByEmail.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: userId,
      passwordHash,
      totpEnabledAt: null,
      deactivatedAt: null,
    });

    const unknownEmail = await login({ ...request, email: 'unknown@example.com' });
    const wrongPassword = await login({ ...request, password: request.password.trim() });

    expect(unknownEmail.status).toBe(401);
    expect(wrongPassword.status).toBe(401);
    expect(await unknownEmail.json()).toEqual(await wrongPassword.json());
  });

  it('returns 400 before looking up the user when the request is invalid', async () => {
    const response = await login({ ...request, email: 'invalid' });

    expect(response.status).toBe(400);
    const error = ValidationErrorResponse.parse(await response.json());
    expect(error.issues.map(({ path }) => path)).toEqual(['email']);
    expect(findByEmail).not.toHaveBeenCalled();
  });
});

describe('the login limit behind Cloudflare and two Traefiks (UL-476)', () => {
  /** A login whose X-Forwarded-For is what the stack's Traefik passes on. */
  function loginVia(forwardedFor: string) {
    return fetch(`${proxiedUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': forwardedFor },
      body: JSON.stringify(request),
    });
  }

  /** The address the limit was counted for in the last login. */
  function countedFor(): string | undefined {
    return attempts.begin.mock.lastCall?.[1];
  }

  beforeEach(() => {
    attempts.begin.mockResolvedValue({ retryAfterMs: 1000 });
  });

  it('counts each visitor apart: Cloudflare, the edge and the stack Traefik are skipped', async () => {
    // Cloudflare appends the visitor, the edge appends Cloudflare, the stack appends the edge.
    expect((await loginVia('198.51.100.7, 162.158.10.20, 172.19.0.2')).status).toBe(429);
    expect(countedFor()).toBe('198.51.100.7');

    expect((await loginVia('203.0.113.9, 162.158.200.1, 172.19.0.2')).status).toBe(429);
    expect(countedFor()).toBe('203.0.113.9');
  });

  it('ignores addresses a visitor writes into X-Forwarded-For', async () => {
    await loginVia('1.2.3.4, 10.0.0.1, 198.51.100.7, 162.158.10.20, 172.19.0.2');
    expect(countedFor()).toBe('198.51.100.7');
  });

  it('counts a request that bypassed Cloudflare for its own address', async () => {
    // The edge drops X-Forwarded-For from a non-Cloudflare peer and writes that peer.
    await loginVia('203.0.113.66, 172.19.0.2');
    expect(countedFor()).toBe('203.0.113.66');
  });

  it('stops at three hops even when the next address is a Cloudflare one', async () => {
    // A Cloudflare Worker reaches the origin from a Cloudflare address: that is the client.
    await loginVia('1.2.3.4, 162.158.99.99, 162.158.10.20, 172.19.0.2');
    expect(countedFor()).toBe('162.158.99.99');
  });

  it('counts the socket peer without a trust setting', async () => {
    await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7' },
      body: JSON.stringify(request),
    });
    expect(countedFor()).toMatch(/^(::ffff:)?127\.0\.0\.1$/);
  });
});

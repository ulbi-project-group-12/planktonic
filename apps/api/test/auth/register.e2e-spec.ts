import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  PASSWORD_MIN_LENGTH,
  USER_NAME_MIN_LENGTH,
  ValidationErrorResponse,
  type RegisterRequest,
} from '@app/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApp } from '../../src/app.setup.js';
import { AuthModule } from '../../src/modules/auth/auth.module.js';
import { AuthRepository } from '../../src/modules/auth/auth.repository.js';
import { LoginRepository } from '../../src/modules/auth/login/login.repository.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { RegisterRepository } from '../../src/modules/auth/register/register.repository.js';
import { SessionRepository } from '../../src/modules/auth/session/session.repository.js';
import { EmailLinkRepository } from '../../src/modules/auth/email-link/email-link.repository.js';
import { EmailVerificationRepository } from '../../src/modules/auth/email-verification/email-verification.repository.js';
import { GithubOAuthRepository } from '../../src/modules/auth/github/github.repository.js';
import { GoogleAccountRepository } from '../../src/modules/auth/google/google.repository.js';
import { AppleAccountRepository } from '../../src/modules/auth/apple/apple.repository.js';
import { TwoFactorRepository } from '../../src/modules/auth/two-factor/two-factor.repository.js';
import { TwoFactorRecoveryRepository } from '../../src/modules/auth/two-factor/two-factor-recovery.repository.js';
import { PasskeyRepository } from '../../src/modules/auth/passkey/passkey.repository.js';
import { PasswordResetRepository } from '../../src/modules/auth/password-reset/password-reset.repository.js';
import { ReauthRepository } from '../../src/modules/auth/reauth/reauth.repository.js';
import type { RateLimitDecision } from '../../src/core/rate-limit/rate-limit.store.js';
import { RateLimiter } from '../../src/core/rate-limit/rate-limiter.js';
import { SettingsTestingModule } from '../../src/core/settings/settings.testing.js';

const request: RegisterRequest = {
  name: 'Ada',
  email: 'ada@example.com',
  password: 'example-passphrase',
  confirmPassword: 'example-passphrase',
};
const user = {
  id: '019a8f00-0000-7000-8000-000000000004',
  name: request.name,
  email: request.email,
};
const create = vi.fn<RegisterRepository['create']>();
const isBlocked = vi.fn<PasswordBreachService['isBlocked']>();
// The registration's letter limit (UL-158); Redis is not part of this spec.
const consume = vi.fn<() => Promise<RateLimitDecision>>();

let app: INestApplication | undefined;
let baseUrl: string;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AuthModule, SettingsTestingModule] })
    .overrideProvider(PasswordBreachService)
    .useValue({ isBlocked })
    .overrideProvider(RegisterRepository)
    .useValue({ create })
    .overrideProvider(LoginRepository)
    .useValue({})
    .overrideProvider(SessionRepository)
    .useValue({})
    .overrideProvider(EmailLinkRepository)
    .useValue({})
    .overrideProvider(EmailVerificationRepository)
    .useValue({})
    .overrideProvider(AuthRepository)
    .useValue({})
    .overrideProvider(RateLimiter)
    .useValue({ consume })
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
  create.mockReset();
  isBlocked.mockReset().mockResolvedValue(false);
  consume.mockReset().mockResolvedValue({ allowed: true });
});

afterAll(async () => {
  await app?.close();
});

function register(body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('POST /api/auth/register', () => {
  it('creates the account when the client letter budget is spent', async () => {
    consume.mockResolvedValue({ allowed: false, retryAfterMs: 90_500 });
    create.mockResolvedValue(user);

    const response = await register(request);

    expect(response.status).toBe(201);
    expect(create).toHaveBeenCalledOnce();
  });

  it('returns 201 with exactly the public user fields', async () => {
    create.mockImplementation((_name, _email, passwordHash) =>
      Promise.resolve({ ...user, password: request.password, passwordHash }),
    );

    const response = await register(request);

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(user);
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]?.[3]).toBe('en');
  });

  it('saves the language of the request with the account (UL-451)', async () => {
    create.mockResolvedValue(user);

    expect((await register(request, { 'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8' })).status).toBe(
      201,
    );
    expect(create.mock.calls[0]?.[3]).toBe('ru');
  });

  it('returns HTTP 400 with a password issue for a blocked password', async () => {
    isBlocked.mockResolvedValue(true);
    const response = await register(request);

    expect(response.status).toBe(400);
    expect(ValidationErrorResponse.parse(await response.json()).issues).toEqual([
      {
        path: 'password',
        code: 'auth.password_compromised',
        message:
          'This password is too common or has appeared in a data breach. Choose another one.',
      },
    ]);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    { body: {}, paths: ['name', 'email', 'password', 'confirmPassword'] },
    { body: { ...request, name: ' ', email: 'invalid' }, paths: ['name', 'email'] },
    { body: { ...request, name: 'A\u0000da' }, paths: ['name'] },
    {
      body: { ...request, password: 'bad-pass', confirmPassword: 'bad-pass' },
      paths: ['password'],
    },
    { body: { ...request, confirmPassword: 'different-passphrase' }, paths: ['confirmPassword'] },
    // Longer than the btree row limit of the lower(email) index: a 400 here, not a database error.
    { body: { ...request, email: `${'a'.repeat(3000)}@example.com` }, paths: ['email'] },
  ])(
    'returns 400 for invalid fields $paths without calling the repository',
    async ({ body, paths }) => {
      const response = await register(body);
      const payload: unknown = await response.json();

      expect(response.status).toBe(400);
      const error = ValidationErrorResponse.parse(payload);
      expect(error.issues.map(({ path }) => path)).toEqual(paths);
      expect(payload).toEqual(error);
      expect(JSON.stringify(payload)).not.toMatch(
        /example-passphrase|different-passphrase|bad-pass/,
      );
      expect(create).not.toHaveBeenCalled();
    },
  );

  it('gives every validation issue a code and its params', async () => {
    const response = await register({
      name: ' ',
      email: 'invalid',
      password: 'short',
      confirmPassword: 'other',
    });

    expect(response.status).toBe(400);
    const error = ValidationErrorResponse.parse(await response.json());
    expect(error.code).toBe('validation.failed');
    expect(error.issues.map(({ path, code, params }) => ({ path, code, params }))).toEqual([
      { path: 'name', code: 'validation.too_short', params: { minimum: USER_NAME_MIN_LENGTH } },
      { path: 'email', code: 'validation.invalid_email', params: undefined },
      {
        path: 'password',
        code: 'auth.password_too_short',
        params: { minimum: PASSWORD_MIN_LENGTH },
      },
      { path: 'confirmPassword', code: 'auth.passwords_mismatch', params: undefined },
    ]);
  });

  it('codes a missing field as required', async () => {
    const response = await register({});

    const error = ValidationErrorResponse.parse(await response.json());
    expect(new Set(error.issues.map(({ code }) => code))).toEqual(new Set(['validation.required']));
  });

  it('returns 409 with only the email conflict details', async () => {
    create.mockResolvedValue(null);

    const response = await register(request);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      statusCode: 409,
      code: 'auth.email_taken',
      message: 'Email is already in use',
      issues: [{ path: 'email', code: 'auth.email_taken', message: 'Email is already in use' }],
    });
    expect(create).toHaveBeenCalledOnce();
  });

  it('returns a generic 500 when the repository fails unexpectedly', async () => {
    create.mockRejectedValue(new Error('Database driver detail: synthetic test marker'));

    const response = await register(request);

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      statusCode: 500,
      code: 'server.internal',
      message: 'Internal server error',
    });
    expect(create).toHaveBeenCalledOnce();
  });
});

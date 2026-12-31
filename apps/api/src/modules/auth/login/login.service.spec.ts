import { createHash } from 'node:crypto';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { hash } from 'argon2';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { LoginAttemptsConnection } from './login-attempts.connection.js';
import { LoginAttemptsStore } from './login-attempts.store.js';
import { LoginRepository } from './login.repository.js';
import { SessionIssuer } from '../session/session-issuer.js';
import { LoginService } from './login.service.js';
import { SessionRepository } from '../session/session.repository.js';
import { TwoFactorService } from '../two-factor/two-factor.service.js';
import { SettingsService } from '../../../core/settings/settings.service.js';
import { settingsStub } from '../../../core/settings/settings.testing.js';

const request = { email: 'ada@example.com', password: 'example-passphrase' };
const accessSecret = 'test-only-access-token-signing-secret';
const refreshSecret = 'test-only-refresh-token-signing-secret';
let passwordHash: string;

beforeAll(async () => {
  passwordHash = await hash(request.password);
});

async function setup(
  options: { accessSecret?: string | null; refreshSecret?: string | null } = {},
) {
  const findByEmail = vi.fn<LoginRepository['findByEmail']>();
  const createSession = vi
    .fn<SessionRepository['createIfPasswordUnchanged']>()
    .mockResolvedValue(true);
  const signAsync = vi.fn();
  const createLoginChallenge = vi
    .fn<TwoFactorService['createLoginChallenge']>()
    .mockResolvedValue('ticket');
  const store = {
    begin: vi.fn().mockResolvedValue({ id: 'reservation' }),
    finish: vi.fn().mockResolvedValue(undefined),
  } as unknown as LoginAttemptsStore;
  const config = {
    get: (key: 'JWT_ACCESS_SECRET' | 'JWT_REFRESH_SECRET') =>
      key === 'JWT_ACCESS_SECRET'
        ? Object.hasOwn(options, 'accessSecret')
          ? options.accessSecret
          : accessSecret
        : Object.hasOwn(options, 'refreshSecret')
          ? options.refreshSecret
          : refreshSecret,
  };
  const moduleRef = await Test.createTestingModule({
    providers: [
      { provide: SettingsService, useValue: settingsStub() },
      LoginService,
      SessionIssuer,
      {
        provide: LoginAttemptsConnection,
        useValue: {
          run: (operation: (store: LoginAttemptsStore) => Promise<unknown>) => operation(store),
        },
      },
      { provide: LoginRepository, useValue: { findByEmail } },
      {
        provide: SessionRepository,
        useValue: { createIfPasswordUnchanged: createSession },
      },
      { provide: TwoFactorService, useValue: { createLoginChallenge } },
      { provide: JwtService, useValue: { signAsync } },
      { provide: ConfigService, useValue: { get: config.get } },
    ],
  }).compile();
  return {
    service: moduleRef.get(LoginService),
    findByEmail,
    createSession,
    createLoginChallenge,
    signAsync,
    store,
  };
}

describe('LoginService.login', () => {
  it('fails before looking up the account when the access secret is missing', async () => {
    const { service, findByEmail, signAsync } = await setup({ accessSecret: undefined });

    await expect(service.login(request, '127.0.0.1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(findByEmail).not.toHaveBeenCalled();
    expect(signAsync).not.toHaveBeenCalled();
  });

  it('fails before looking up the account when the refresh secret is missing', async () => {
    const { service, findByEmail, signAsync } = await setup({ refreshSecret: undefined });

    await expect(service.login(request, '127.0.0.1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(findByEmail).not.toHaveBeenCalled();
    expect(signAsync).not.toHaveBeenCalled();
  });

  it('rejects an account with a disabled password without signing a token', async () => {
    const { service, findByEmail, signAsync } = await setup();
    findByEmail.mockResolvedValue({
      id: '019a8f00-0000-7000-8000-000000000004',
      passwordHash: '!',
      totpEnabledAt: null,
      deactivatedAt: null,
    });

    await expect(service.login(request, '127.0.0.1')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(signAsync).not.toHaveBeenCalled();
  });

  it.each([null, new Date()])(
    'names a blocked account after the right password only, before the second factor (UL-565)',
    async (totpEnabledAt) => {
      const { service, findByEmail, createSession, createLoginChallenge, store } = await setup();
      findByEmail.mockResolvedValue({
        id: '019a8f00-0000-7000-8000-000000000004',
        passwordHash,
        totpEnabledAt,
        deactivatedAt: new Date(),
      });

      await expect(service.login(request, '127.0.0.1')).rejects.toMatchObject({
        status: 403,
        response: expect.objectContaining({ code: 'auth.account_blocked' }) as unknown,
      });
      expect(store.finish).toHaveBeenLastCalledWith(
        request.email,
        '127.0.0.1',
        'reservation',
        'challenge',
      );

      await expect(
        service.login({ ...request, password: 'wrong-passphrase' }, '127.0.0.1'),
      ).rejects.toMatchObject({
        status: 401,
        response: expect.objectContaining({ code: 'auth.invalid_credentials' }) as unknown,
      });
      expect(store.finish).toHaveBeenLastCalledWith(
        request.email,
        '127.0.0.1',
        'reservation',
        'failure',
      );
      expect(createSession).not.toHaveBeenCalled();
      expect(createLoginChallenge).not.toHaveBeenCalled();
    },
  );

  it('answers a second-factor sign-in whose password was just replaced as a wrong password (UL-811)', async () => {
    const { service, findByEmail, createLoginChallenge, store } = await setup();
    findByEmail.mockResolvedValue({
      id: '019a8f00-0000-7000-8000-000000000004',
      passwordHash,
      totpEnabledAt: new Date(),
      deactivatedAt: null,
    });
    createLoginChallenge.mockResolvedValue(null);

    await expect(service.login(request, '127.0.0.1')).rejects.toMatchObject({
      status: 401,
      response: expect.objectContaining({ code: 'auth.invalid_credentials' }) as unknown,
    });
    expect(store.finish).toHaveBeenCalledWith(request.email, '127.0.0.1', 'reservation', 'failure');
  });

  it('propagates unexpected repository errors without signing a token', async () => {
    const { service, findByEmail, signAsync, store } = await setup();
    const failure = new Error('connection lost');
    findByEmail.mockRejectedValue(failure);

    await expect(service.login(request, '127.0.0.1')).rejects.toBe(failure);
    expect(store.finish).toHaveBeenCalledWith(
      request.email,
      '127.0.0.1',
      'reservation',
      'cancelled',
    );
    expect(signAsync).not.toHaveBeenCalled();
  });

  it('creates a session and returns both tokens for valid credentials', async () => {
    const userId = '019a8f00-0000-7000-8000-000000000004';
    const { service, findByEmail, createSession, signAsync } = await setup();
    findByEmail.mockResolvedValue({
      id: userId,
      passwordHash,
      totpEnabledAt: null,
      deactivatedAt: null,
    });
    signAsync.mockImplementation((payload: { sub: string; sid: string }) =>
      Promise.resolve(`signed-${payload.sub}-${payload.sid}`),
    );

    const result = await service.login(request, '127.0.0.1', 'TestAgent/1.0');

    expect(result.accessToken).toMatch(/^signed-/);
    expect(result.refreshToken).toMatch(/^signed-/);
    expect(createSession).toHaveBeenCalledTimes(1);
    const sessionCall = createSession.mock.calls[0]![0];
    expect(sessionCall.userId).toBe(userId);
    expect(sessionCall.refreshTokenHash).toBe(
      createHash('sha256').update(result.refreshToken).digest('hex'),
    );
    expect(sessionCall.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('gives an account without a saved language the one it signs in with (UL-451)', async () => {
    const userId = '019a8f00-0000-7000-8000-000000000004';
    const { service, findByEmail, createSession, signAsync } = await setup();
    findByEmail.mockResolvedValue({
      id: userId,
      passwordHash,
      totpEnabledAt: null,
      deactivatedAt: null,
    });
    signAsync.mockResolvedValue('signed-token');

    await service.login(request, '127.0.0.1', undefined, 'ru');

    // With the session, in one write: a sign-in that fails to start saves no language.
    expect(createSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId }),
      passwordHash,
      'ru',
      null,
    );
  });

  it('refuses the login when the password was dropped after it was verified (UL-158)', async () => {
    const { service, findByEmail, createSession, signAsync } = await setup();
    findByEmail.mockResolvedValue({
      id: '019a8f00-0000-7000-8000-000000000004',
      passwordHash,
      totpEnabledAt: null,
      deactivatedAt: null,
    });
    signAsync.mockResolvedValue('signed-token');
    // The first email-link sign-in replaced the hash between the check and the insert.
    createSession.mockResolvedValue(false);

    await expect(service.login(request, '127.0.0.1')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(createSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: '019a8f00-0000-7000-8000-000000000004' }),
      passwordHash,
      'en',
      null,
    );
  });

  it('touches no language when the password is wrong', async () => {
    const { service, findByEmail, createSession } = await setup();
    findByEmail.mockResolvedValue({
      id: '019a8f00-0000-7000-8000-000000000004',
      passwordHash,
      totpEnabledAt: null,
      deactivatedAt: null,
    });

    await expect(
      service.login({ ...request, password: 'wrong-passphrase-x' }, '127.0.0.1', undefined, 'ru'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(createSession).not.toHaveBeenCalled();
  });
});

describe('LoginService browser detection', () => {
  it.each([
    ['Edge', 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0', 'Edge 131'],
    ['Opera', 'Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36 OPR/106.0.0.0', 'Opera 106'],
    [
      'Yandex Browser',
      'Mozilla/5.0 Chrome/128.0.0.0 Safari/537.36 YaBrowser/24.10.0.0',
      'YaBrowser 24',
    ],
    ['Chrome', 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36', 'Chrome 131'],
    ['Firefox', 'Mozilla/5.0 Firefox/133.0', 'Firefox 133'],
    ['Safari', 'Mozilla/5.0 Safari/17.0', 'Safari 17'],
    [
      'desktop Safari',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
      'Safari 17',
    ],
    [
      'Chrome on iOS',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
      'Chrome 131',
    ],
    [
      'Firefox on iOS',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15',
      'Firefox 133',
    ],
  ])('records %s without falling back to Chrome', async (_name, userAgent, browser) => {
    const { service, findByEmail, createSession, signAsync } = await setup();
    findByEmail.mockResolvedValue({
      id: '019a8f00-0000-7000-8000-000000000004',
      passwordHash,
      totpEnabledAt: null,
      deactivatedAt: null,
    });
    signAsync.mockResolvedValue('signed-token');

    await service.login(request, '127.0.0.1', userAgent);

    expect(createSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ browser }),
      passwordHash,
      'en',
      null,
    );
  });
});

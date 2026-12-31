import { createHash, randomUUID } from 'node:crypto';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { AuthRepository } from '../auth.repository.js';
import { SessionSockets } from '../../../core/realtime/session-sockets.js';
import { VoiceRevocationService } from '../../voice/voice-revocation.service.js';
import { SessionRepository } from '../session/session.repository.js';
import { REFRESH_RETRY_GRACE_SECONDS, RefreshService } from './refresh.service.js';
import { SettingsService } from '../../../core/settings/settings.service.js';
import { settingsStub } from '../../../core/settings/settings.testing.js';

const accessSecret = 'test-only-access-token-signing-secret';
const refreshSecret = 'test-only-refresh-token-signing-secret';
const userId = '019a8f00-0000-7000-8000-000000000001';
const sessionId = '019a8f00-0000-7000-8000-000000000002';
const DAY_MS = 24 * 60 * 60 * 1000;

async function setup(
  options: {
    accessSecret?: string | null;
    refreshSecret?: string | null;
    refreshTtlDays?: number;
  } = {},
) {
  const jwt = new JwtService();
  const findActiveByIdWithUser = vi.fn<SessionRepository['findActiveByIdWithUser']>();
  const findActiveById = vi.fn<AuthRepository['findActiveById']>();
  const rotateRefreshToken = vi.fn<SessionRepository['rotateRefreshToken']>();
  const rotateWithinGrace = vi
    .fn<SessionRepository['rotateWithinGrace']>()
    .mockResolvedValue(false);
  const revoke = vi.fn<SessionRepository['revokeOwned']>().mockResolvedValue({ count: 1 });
  const recordSessions = vi.fn().mockResolvedValue(undefined);
  const disconnectSession = vi.fn<SessionSockets['disconnectSession']>();
  const isRevokedOwned = vi.fn<SessionRepository['isRevokedOwned']>().mockResolvedValue(false);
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
      {
        provide: SettingsService,
        useValue: settingsStub(
          options.refreshTtlDays === undefined
            ? {}
            : { 'session.refresh_ttl_days': options.refreshTtlDays },
        ),
      },
      RefreshService,
      { provide: JwtService, useValue: jwt },
      { provide: ConfigService, useValue: { get: config.get } },
      {
        provide: SessionRepository,
        useValue: {
          findActiveByIdWithUser,
          rotateRefreshToken,
          rotateWithinGrace,
          revokeOwned: revoke,
          isRevokedOwned,
        },
      },
      { provide: AuthRepository, useValue: { findActiveById } },
      { provide: SessionSockets, useValue: { disconnectSession } },
      { provide: VoiceRevocationService, useValue: { recordSessions } },
    ],
  }).compile();
  return {
    service: moduleRef.get(RefreshService),
    jwt,
    findActiveByIdWithUser,
    findActiveById,
    rotateRefreshToken,
    rotateWithinGrace,
    revoke,
    recordSessions,
    disconnectSession,
    isRevokedOwned,
  };
}

function makeRefreshToken(
  jwt: JwtService,
  overrides: { sid?: string; sub?: string; exp?: string } = {},
): string {
  const payload: { sub: string; sid: string; jti: string } = {
    sub: overrides.sub ?? userId,
    sid: overrides.sid ?? sessionId,
    jti: randomUUID(),
  };
  const options = {
    secret: refreshSecret,
    algorithm: 'HS256',
    expiresIn: overrides.exp ?? '7d',
  } as const;
  return jwt.sign(payload, options as Parameters<JwtService['sign']>[1]);
}

describe('RefreshService.refresh', () => {
  it('rejects when the access secret is missing', async () => {
    const { service } = await setup({ accessSecret: undefined });
    await expect(service.refresh('token')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('rejects when the refresh secret is missing', async () => {
    const { service } = await setup({ refreshSecret: undefined });
    await expect(service.refresh('token')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('rejects a missing token', async () => {
    const { service } = await setup();
    await expect(service.refresh(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a malformed token', async () => {
    const { service } = await setup();
    await expect(service.refresh('not-a-jwt')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects an expired token', async () => {
    const { service, jwt } = await setup();
    const token = makeRefreshToken(jwt, { exp: '-1s' });
    await expect(service.refresh(token)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a token signed with another secret', async () => {
    const { service, jwt } = await setup();
    const token = jwt.sign(
      { sub: userId, sid: sessionId },
      { secret: `${refreshSecret}-other`, expiresIn: '7d' },
    );
    await expect(service.refresh(token)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects when the session is unknown', async () => {
    const { service, jwt, findActiveByIdWithUser, disconnectSession } = await setup();
    findActiveByIdWithUser.mockResolvedValue(null);
    const token = makeRefreshToken(jwt);
    await expect(service.refresh(token)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(disconnectSession).not.toHaveBeenCalled();
  });

  it('repeats the socket cleanup for a token of a session already revoked for its subject', async () => {
    // The request that revoked it (reuse or logout) may have died before its disconnect, or the
    // cross-replica disconnect failed: a repeated reuse finishes the job.
    const { service, jwt, findActiveByIdWithUser, isRevokedOwned, disconnectSession } =
      await setup();
    findActiveByIdWithUser.mockResolvedValue(null);
    isRevokedOwned.mockResolvedValue(true);
    const token = makeRefreshToken(jwt);
    await expect(service.refresh(token)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(isRevokedOwned).toHaveBeenCalledExactlyOnceWith(sessionId, userId);
    expect(disconnectSession).toHaveBeenCalledExactlyOnceWith(sessionId);
  });

  it('rejects when the session user does not match the token sub', async () => {
    const { service, jwt, findActiveByIdWithUser } = await setup();
    findActiveByIdWithUser.mockResolvedValue({
      id: sessionId,
      userId: '019a8f00-0000-7000-8000-000000000003',
      refreshTokenHash: 'hash',
      previousRefreshTokenHash: null,
      refreshRotatedAt: null,
      client: 'WEB' as const,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      createdAt: new Date(),
      lastUsedAt: new Date(),
      revokedAt: null,
      browser: null,
      os: null,
      user: {
        id: '019a8f00-0000-7000-8000-000000000003',
        name: 'Eve',
        email: 'eve@example.com',
        tz: 'Europe/Moscow',
        locale: null,
        passwordHash: '!',
        deactivatedAt: null,
        emailVerifiedAt: null,
      },
    });
    const token = makeRefreshToken(jwt);
    await expect(service.refresh(token)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects when the account is deactivated', async () => {
    const { service, jwt, findActiveByIdWithUser, findActiveById } = await setup();
    findActiveByIdWithUser.mockResolvedValue({
      id: sessionId,
      userId,
      refreshTokenHash: 'hash',
      previousRefreshTokenHash: null,
      refreshRotatedAt: null,
      client: 'WEB' as const,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      createdAt: new Date(),
      lastUsedAt: new Date(),
      revokedAt: null,
      browser: null,
      os: null,
      user: {
        id: userId,
        name: 'Ada',
        email: 'ada@example.com',
        tz: 'Europe/Moscow',
        locale: null,
        passwordHash: '!',
        deactivatedAt: new Date(),
        emailVerifiedAt: null,
      },
    });
    findActiveById.mockResolvedValue(null);
    const token = makeRefreshToken(jwt);
    await expect(service.refresh(token)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('revokes the session and rejects when the token hash does not match', async () => {
    const {
      service,
      jwt,
      findActiveByIdWithUser,
      findActiveById,
      revoke,
      recordSessions,
      disconnectSession,
    } = await setup();
    // A concurrent request may have revoked it first (count 0): the sockets go all the same.
    const tx = {} as never;
    revoke.mockImplementation(async (id, _user, _now, endCalls) => {
      await endCalls(tx, [id]);
      return { count: 0 };
    });
    findActiveByIdWithUser.mockResolvedValue({
      id: sessionId,
      userId,
      refreshTokenHash: 'different-hash',
      previousRefreshTokenHash: null,
      refreshRotatedAt: null,
      client: 'WEB' as const,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      createdAt: new Date(),
      lastUsedAt: new Date(),
      revokedAt: null,
      browser: null,
      os: null,
      user: {
        id: userId,
        name: 'Ada',
        email: 'ada@example.com',
        tz: 'Europe/Moscow',
        locale: null,
        passwordHash: '!',
        deactivatedAt: null,
        emailVerifiedAt: null,
      },
    });
    findActiveById.mockResolvedValue({
      id: userId,
      name: 'Ada',
      email: 'ada@example.com',
      tz: 'Europe/Moscow',
      locale: null,
      emailVerifiedAt: null,
    });
    const token = makeRefreshToken(jwt);
    await expect(service.refresh(token)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(revoke).toHaveBeenCalledWith(sessionId, userId, expect.any(Date), expect.any(Function));
    // What the revoke ends, its call included (UL-1098).
    expect(recordSessions).toHaveBeenCalledExactlyOnceWith(tx, userId, [sessionId]);
    expect(disconnectSession).toHaveBeenCalledExactlyOnceWith(sessionId);
  });

  it('returns new tokens and rotates the stored hash', async () => {
    const { service, jwt, findActiveByIdWithUser, findActiveById, rotateRefreshToken } =
      await setup();
    const token = makeRefreshToken(jwt);
    const tokenHash = createHash('sha256').update(token).digest('hex');
    findActiveByIdWithUser.mockResolvedValue({
      id: sessionId,
      userId,
      refreshTokenHash: tokenHash,
      previousRefreshTokenHash: null,
      refreshRotatedAt: null,
      client: 'WEB' as const,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      createdAt: new Date(),
      lastUsedAt: new Date(),
      revokedAt: null,
      browser: null,
      os: null,
      user: {
        id: userId,
        name: 'Ada',
        email: 'ada@example.com',
        tz: 'Europe/Moscow',
        locale: null,
        passwordHash: '!',
        deactivatedAt: null,
        emailVerifiedAt: null,
      },
    });
    findActiveById.mockResolvedValue({
      id: userId,
      name: 'Ada',
      email: 'ada@example.com',
      tz: 'Europe/Moscow',
      locale: null,
      emailVerifiedAt: null,
    });
    rotateRefreshToken.mockResolvedValue(true);

    const result = await service.refresh(token);

    expect(result.accessToken).toBeTruthy();
    expect(result.refreshToken).toBeTruthy();
    expect(result.sessionId).toBe(sessionId);
    expect(rotateRefreshToken).toHaveBeenCalledWith(
      sessionId,
      expect.any(String),
      expect.any(String),
      expect.any(Date),
      expect.any(Date),
    );
  });

  it('revokes the session when rotation reports no change', async () => {
    const { service, jwt, findActiveByIdWithUser, findActiveById, rotateRefreshToken, revoke } =
      await setup();
    const token = makeRefreshToken(jwt);
    const tokenHash = createHash('sha256').update(token).digest('hex');
    findActiveByIdWithUser.mockResolvedValue({
      id: sessionId,
      userId,
      refreshTokenHash: tokenHash,
      previousRefreshTokenHash: null,
      refreshRotatedAt: null,
      client: 'WEB' as const,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      createdAt: new Date(),
      lastUsedAt: new Date(),
      revokedAt: null,
      browser: null,
      os: null,
      user: {
        id: userId,
        name: 'Ada',
        email: 'ada@example.com',
        tz: 'Europe/Moscow',
        locale: null,
        passwordHash: '!',
        deactivatedAt: null,
        emailVerifiedAt: null,
      },
    });
    findActiveById.mockResolvedValue({
      id: userId,
      name: 'Ada',
      email: 'ada@example.com',
      tz: 'Europe/Moscow',
      locale: null,
      emailVerifiedAt: null,
    });
    rotateRefreshToken.mockResolvedValue(false);

    await expect(service.refresh(token)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(revoke).toHaveBeenCalledWith(sessionId, userId, expect.any(Date), expect.any(Function));
  });
});

describe('RefreshService native clients (UL-492)', () => {
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  const user = {
    id: userId,
    name: 'Ada',
    email: 'ada@example.com',
    tz: 'Europe/Moscow',
    locale: null,
    emailVerifiedAt: null,
  };

  function sessionRow(overrides: {
    refreshTokenHash: string;
    previousRefreshTokenHash?: string | null;
    refreshRotatedAt?: Date | null;
    client?: 'WEB' | 'IOS' | 'ANDROID';
  }) {
    return {
      id: sessionId,
      userId,
      previousRefreshTokenHash: null,
      refreshRotatedAt: null,
      client: 'IOS' as const,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      createdAt: new Date(),
      lastUsedAt: new Date(),
      revokedAt: null,
      browser: null,
      os: null,
      user: { ...user, passwordHash: '!', deactivatedAt: null },
      ...overrides,
    };
  }

  it('rotates a native session from a body token and reports the client', async () => {
    const h = await setup();
    const token = makeRefreshToken(h.jwt);
    h.findActiveByIdWithUser.mockResolvedValue(sessionRow({ refreshTokenHash: sha(token) }));
    h.findActiveById.mockResolvedValue(user);
    h.rotateRefreshToken.mockResolvedValue(true);

    const result = await h.service.refresh(token, true);

    expect(result.client).toBe('IOS');
    expect(result.refreshToken).not.toBe(token);
    expect(h.rotateWithinGrace).not.toHaveBeenCalled();
  });

  it('refuses a web session token sent in the body, without ending the session', async () => {
    const h = await setup();
    const token = makeRefreshToken(h.jwt);
    h.findActiveByIdWithUser.mockResolvedValue(
      sessionRow({ refreshTokenHash: sha(token), client: 'WEB' }),
    );

    await expect(h.service.refresh(token, true)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(h.revoke).not.toHaveBeenCalled();
    expect(h.rotateRefreshToken).not.toHaveBeenCalled();
  });

  it('refuses a native session token sent as the cookie, without ending the session', async () => {
    const h = await setup();
    const token = makeRefreshToken(h.jwt);
    h.findActiveByIdWithUser.mockResolvedValue(sessionRow({ refreshTokenHash: sha(token) }));

    await expect(h.service.refresh(token)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(h.revoke).not.toHaveBeenCalled();
  });

  it('accepts the replaced token once more inside the retry window', async () => {
    const h = await setup();
    const previous = makeRefreshToken(h.jwt);
    h.findActiveByIdWithUser.mockResolvedValue(
      sessionRow({
        refreshTokenHash: 'current-hash',
        previousRefreshTokenHash: sha(previous),
        refreshRotatedAt: new Date(Date.now() - 5_000),
      }),
    );
    h.findActiveById.mockResolvedValue(user);
    h.rotateRefreshToken.mockResolvedValue(false);
    h.rotateWithinGrace.mockResolvedValue(true);

    const result = await h.service.refresh(previous, true);

    expect(result.refreshToken).toBeTruthy();
    expect(h.rotateWithinGrace).toHaveBeenCalledWith(
      sessionId,
      sha(previous),
      expect.any(String),
      expect.any(Date),
      expect.any(Date),
      expect.any(Date),
    );
    expect(h.revoke).not.toHaveBeenCalled();
  });

  it('ends the session for the replaced token after the retry window', async () => {
    const h = await setup();
    const previous = makeRefreshToken(h.jwt);
    h.findActiveByIdWithUser.mockResolvedValue(
      sessionRow({
        refreshTokenHash: 'current-hash',
        previousRefreshTokenHash: sha(previous),
        refreshRotatedAt: new Date(Date.now() - (REFRESH_RETRY_GRACE_SECONDS + 1) * 1000),
      }),
    );

    h.findActiveById.mockResolvedValue(user);

    await expect(h.service.refresh(previous, true)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(h.revoke).toHaveBeenCalledWith(
      sessionId,
      userId,
      expect.any(Date),
      expect.any(Function),
    );
    expect(h.rotateRefreshToken).not.toHaveBeenCalled();
  });

  it('gives a web session no retry window', async () => {
    const h = await setup();
    const previous = makeRefreshToken(h.jwt);
    h.findActiveByIdWithUser.mockResolvedValue(
      sessionRow({
        refreshTokenHash: 'current-hash',
        previousRefreshTokenHash: sha(previous),
        refreshRotatedAt: new Date(),
        client: 'WEB',
      }),
    );

    h.findActiveById.mockResolvedValue(user);

    await expect(h.service.refresh(previous)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(h.revoke).toHaveBeenCalledWith(
      sessionId,
      userId,
      expect.any(Date),
      expect.any(Function),
    );
  });

  it('ends the session for an older token than the replaced one', async () => {
    const h = await setup();
    const older = makeRefreshToken(h.jwt);
    h.findActiveByIdWithUser.mockResolvedValue(
      sessionRow({
        refreshTokenHash: 'current-hash',
        previousRefreshTokenHash: 'previous-hash',
        refreshRotatedAt: new Date(),
      }),
    );

    h.findActiveById.mockResolvedValue(user);

    await expect(h.service.refresh(older, true)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(h.revoke).toHaveBeenCalledWith(
      sessionId,
      userId,
      expect.any(Date),
      expect.any(Function),
    );
  });

  it('starts the next window at the rotation, not when the request arrived', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const h = await setup();
      const token = makeRefreshToken(h.jwt);
      h.findActiveByIdWithUser.mockResolvedValue(sessionRow({ refreshTokenHash: sha(token) }));
      h.findActiveById.mockResolvedValue(user);
      h.rotateRefreshToken.mockResolvedValue(true);
      const arrived = Date.now();
      // Signing the new token takes a while: the clock moves on before the rotation is written.
      const sign = h.jwt.signAsync.bind(h.jwt);
      vi.spyOn(h.jwt, 'signAsync').mockImplementation(
        (...args: Parameters<JwtService['signAsync']>) => {
          vi.setSystemTime(Date.now() + 2_000);
          return sign(...args);
        },
      );

      await h.service.refresh(token, true);

      const rotatedAt = h.rotateRefreshToken.mock.calls[0]![3];
      expect(rotatedAt.getTime()).toBeGreaterThanOrEqual(arrived + 2_000);
    } finally {
      vi.useRealTimers();
    }
  });

  // UL-874: the session lives `session.refresh_ttl_days` since its last use, not since sign-in.
  it.each([
    { path: 'the rotation', days: 7, daysLeft: 1 / 24 },
    { path: 'the retry window', days: 7, daysLeft: 1 / 24 },
    // A lowered setting applies from the next refresh: the row never outlives its own token.
    { path: 'the rotation', days: 2, daysLeft: 80 },
    { path: 'the retry window', days: 2, daysLeft: 80 },
  ])(
    'ends the session with its new token through $path: $days days, $daysLeft were left',
    async ({ path, days, daysLeft }) => {
      const h = await setup({ refreshTtlDays: days });
      const inGrace = path === 'the retry window';
      const token = makeRefreshToken(h.jwt);
      h.findActiveByIdWithUser.mockResolvedValue({
        ...sessionRow(
          inGrace
            ? {
                refreshTokenHash: 'current-hash',
                previousRefreshTokenHash: sha(token),
                refreshRotatedAt: new Date(Date.now() - 5_000),
              }
            : { refreshTokenHash: sha(token) },
        ),
        expiresAt: new Date(Date.now() + daysLeft * DAY_MS),
      });
      h.findActiveById.mockResolvedValue(user);
      h.rotateRefreshToken.mockResolvedValue(!inGrace);
      h.rotateWithinGrace.mockResolvedValue(inGrace);

      const before = Date.now();
      const result = await h.service.refresh(token, true);
      const after = Date.now();

      const end = inGrace
        ? h.rotateWithinGrace.mock.calls[0]![5]
        : h.rotateRefreshToken.mock.calls[0]![4];
      expect(end.getTime()).toBeGreaterThanOrEqual(before + days * DAY_MS);
      expect(end.getTime()).toBeLessThanOrEqual(after + days * DAY_MS);
      const { exp } = h.jwt.decode<{ exp: number }>(result.refreshToken);
      expect(exp).toBe(Math.floor(end.getTime() / 1000));
    },
  );
});

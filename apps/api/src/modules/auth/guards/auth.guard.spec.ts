import { type ExecutionContext, HttpException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { AccessTokenVerifier } from '../access-token.verifier.js';
import { AuthRepository } from '../auth.repository.js';
import type { AuthRequest } from '../auth.request.js';
import { AllowUnverifiedEmail } from '../decorators/allow-unverified-email.decorator.js';
import { Public } from '../decorators/public.decorator.js';
import { SessionRepository } from '../session/session.repository.js';
import { AuthGuard } from './auth.guard.js';

const secret = 'test-only-access-token-signing-secret';
const userId = '019a8f00-0000-7000-8000-000000000004';
const sessionId = '019a8f00-0000-7000-8000-000000000005';
/** The user row as the repository returns it: a confirmed account. */
const row = {
  id: userId,
  name: 'Ada',
  email: 'ada@example.com',
  tz: 'Europe/Berlin',
  locale: null,
  emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
};
/** The profile the guard attaches (UL-158: the verified flag, not its timestamp). */
const profile = {
  id: row.id,
  name: row.name,
  email: row.email,
  tz: row.tz,
  locale: row.locale,
  emailVerified: true,
};
const session = {
  id: sessionId,
  userId,
  browser: null,
  os: null,
  refreshTokenHash: 'hash',
  expiresAt: new Date(Date.now() + 60_000),
  createdAt: new Date(),
  lastUsedAt: new Date(),
  revokedAt: null,
};

async function setup() {
  const jwt = new JwtService({ secret });
  const findActiveById = vi.fn<AuthRepository['findActiveById']>();
  const findActiveSessionById = vi.fn<SessionRepository['findActiveById']>();
  const moduleRef = await Test.createTestingModule({
    providers: [
      AuthGuard,
      AccessTokenVerifier,
      { provide: JwtService, useValue: jwt },
      { provide: ConfigService, useValue: { get: () => secret } },
      { provide: AuthRepository, useValue: { findActiveById } },
      { provide: SessionRepository, useValue: { findActiveById: findActiveSessionById } },
    ],
  }).compile();
  return { guard: moduleRef.get(AuthGuard), jwt, findActiveById, findActiveSessionById };
}

class TestController {
  @Public()
  publicRoute() {}

  protectedRoute() {}

  @AllowUnverifiedEmail()
  unverifiedAllowedRoute() {}
}

function requestWithToken(token?: string, route: keyof TestController = 'protectedRoute') {
  const request: AuthRequest = {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  };
  return {
    getHandler: () => TestController.prototype[route],
    getClass: () => TestController,
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as unknown as ExecutionContext;
}

describe('AuthGuard.canActivate', () => {
  it('allows a public route without checking the token or looking up the account', async () => {
    const { guard, jwt, findActiveById } = await setup();
    const verify = vi.spyOn(jwt, 'verifyAsync');

    const context = requestWithToken(undefined, 'publicRoute');
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(context.switchToHttp().getRequest<AuthRequest>().user).toBeUndefined();
    await expect(guard.canActivate(requestWithToken('invalid', 'publicRoute'))).resolves.toBe(true);
    expect(verify).not.toHaveBeenCalled();
    expect(findActiveById).not.toHaveBeenCalled();
  });

  it('rejects a protected route without a token', async () => {
    const { guard, findActiveById } = await setup();

    await expect(guard.canActivate(requestWithToken())).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(findActiveById).not.toHaveBeenCalled();
  });

  it('attaches the active account profile for a valid token and session', async () => {
    const { guard, jwt, findActiveById, findActiveSessionById } = await setup();
    findActiveById.mockResolvedValue(row);
    findActiveSessionById.mockResolvedValue(session);
    const token = jwt.sign({ sub: userId, sid: sessionId }, { expiresIn: '15m' });

    const context = requestWithToken(token);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(findActiveSessionById).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(findActiveById).toHaveBeenCalledExactlyOnceWith(userId);
    expect(context.switchToHttp().getRequest<AuthRequest>().user).toEqual(profile);
  });

  it('rejects the token when no active account matches', async () => {
    const { guard, jwt, findActiveById, findActiveSessionById } = await setup();
    findActiveById.mockResolvedValue(null);
    findActiveSessionById.mockResolvedValue(session);
    const token = jwt.sign({ sub: userId, sid: sessionId }, { expiresIn: '15m' });

    const context = requestWithToken(token);
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(context.switchToHttp().getRequest<AuthRequest>().user).toBeUndefined();
  });

  it('rejects the token when its session is revoked or unknown', async () => {
    const { guard, jwt, findActiveById, findActiveSessionById } = await setup();
    findActiveSessionById.mockResolvedValue(null);
    const token = jwt.sign({ sub: userId, sid: sessionId }, { expiresIn: '15m' });

    await expect(guard.canActivate(requestWithToken(token))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(findActiveById).not.toHaveBeenCalled();
  });

  it('rejects the token when its session belongs to another user', async () => {
    const { guard, jwt, findActiveById, findActiveSessionById } = await setup();
    findActiveSessionById.mockResolvedValue({
      ...session,
      userId: '019a8f00-0000-7000-8000-000000000006',
    });
    const token = jwt.sign({ sub: userId, sid: sessionId }, { expiresIn: '15m' });

    await expect(guard.canActivate(requestWithToken(token))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(findActiveById).not.toHaveBeenCalled();
  });

  it.each([
    ['an expired token', { expiresIn: '-1s' }],
    ['a token signed with another secret', { expiresIn: '15m', secret: `${secret}-other` }],
    ['a token signed with another algorithm', { expiresIn: '15m', algorithm: 'HS512' }],
  ] as const)('rejects %s before looking up the account', async (_name, options) => {
    const { guard, jwt, findActiveById } = await setup();
    const token = jwt.sign({ sub: userId }, options);

    await expect(guard.canActivate(requestWithToken(token))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(findActiveById).not.toHaveBeenCalled();
  });

  it('rejects a signed token with no expiry before looking up the account', async () => {
    const { guard, jwt, findActiveById } = await setup();
    const token = jwt.sign({ sub: userId });

    await expect(guard.canActivate(requestWithToken(token))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(findActiveById).not.toHaveBeenCalled();
  });

  it('refuses an unconfirmed account on a protected route with auth.email_not_verified', async () => {
    const { guard, jwt, findActiveById, findActiveSessionById } = await setup();
    findActiveById.mockResolvedValue({ ...row, emailVerifiedAt: null });
    findActiveSessionById.mockResolvedValue(session);
    const token = jwt.sign({ sub: userId, sid: sessionId }, { expiresIn: '15m' });

    const context = requestWithToken(token);
    const refusal = await guard.canActivate(context).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(HttpException);
    expect((refusal as HttpException).getStatus()).toBe(403);
    expect((refusal as HttpException).getResponse()).toMatchObject({
      code: 'auth.email_not_verified',
    });
    expect(context.switchToHttp().getRequest<AuthRequest>().user).toBeUndefined();
  });

  it('lets an unconfirmed account reach a route marked AllowUnverifiedEmail', async () => {
    const { guard, jwt, findActiveById, findActiveSessionById } = await setup();
    findActiveById.mockResolvedValue({ ...row, emailVerifiedAt: null });
    findActiveSessionById.mockResolvedValue(session);
    const token = jwt.sign({ sub: userId, sid: sessionId }, { expiresIn: '15m' });

    const context = requestWithToken(token, 'unverifiedAllowedRoute');
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(context.switchToHttp().getRequest<AuthRequest>().user).toEqual({
      ...profile,
      emailVerified: false,
    });
  });
});

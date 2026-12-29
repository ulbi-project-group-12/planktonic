import {
  type ExecutionContext,
  HttpException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { RequireAccess } from '../../../core/access/access.decorator.js';
import { AccessTokenVerifier } from '../access-token.verifier.js';
import type { AuthRequest } from '../auth.request.js';
import { AllowUnverifiedEmail } from '../decorators/allow-unverified-email.decorator.js';
import { Public } from '../decorators/public.decorator.js';
import { SessionRepository } from '../session/session.repository.js';
import { AuthGuard } from './auth.guard.js';
import { ImpersonationAuditor } from '../impersonation-audit.repository.js';
import { ActorContext } from '../../../core/access/actor-context.js';
import { SettingsService } from '../../../core/settings/settings.service.js';
import { settingsStub } from '../../../core/settings/settings.testing.js';

const secret = 'test-only-access-token-signing-secret';
const userId = '019a8f00-0000-7000-8000-000000000004';
const sessionId = '019a8f00-0000-7000-8000-000000000005';
/** The user row as the session join returns it: a confirmed account. */
const row = {
  id: userId,
  name: 'Ada',
  email: 'ada@example.com',
  tz: 'Europe/Berlin',
  locale: null,
  emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
  deactivatedAt: null,
  passwordHash: 'hash',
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
  previousRefreshTokenHash: null,
  refreshRotatedAt: null,
  client: 'WEB' as const,
  expiresAt: new Date(Date.now() + 60_000),
  createdAt: new Date(),
  lastUsedAt: new Date(),
  revokedAt: null,
};

async function setup() {
  const jwt = new JwtService({ secret });
  const findActiveSessionById = vi.fn<SessionRepository['findActiveByIdWithUser']>();
  const recordImpersonation = vi.fn<ImpersonationAuditor['record']>().mockResolvedValue();
  const moduleRef = await Test.createTestingModule({
    providers: [
      AuthGuard,
      AccessTokenVerifier,
      { provide: JwtService, useValue: jwt },
      { provide: ConfigService, useValue: { get: () => secret } },
      {
        provide: SettingsService,
        useValue: settingsStub({ 'impersonation.enabled': true }),
      },
      { provide: ImpersonationAuditor, useValue: { record: recordImpersonation } },
      { provide: SessionRepository, useValue: { findActiveByIdWithUser: findActiveSessionById } },
    ],
  }).compile();
  return { guard: moduleRef.get(AuthGuard), jwt, findActiveSessionById, recordImpersonation };
}

class TestController {
  @Public()
  publicRoute() {}

  protectedRoute() {}

  @AllowUnverifiedEmail()
  unverifiedAllowedRoute() {}

  @RequireAccess({ kind: 'platform', permission: 'platform.settings.read' })
  platformRoute() {}
}

function requestWithToken(token?: string, route: keyof TestController = 'protectedRoute') {
  const request: AuthRequest = {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    method: 'GET',
    originalUrl: '/api/admin/settings',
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
    const { guard, jwt, findActiveSessionById } = await setup();
    const verify = vi.spyOn(jwt, 'verifyAsync');

    const context = requestWithToken(undefined, 'publicRoute');
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(context.switchToHttp().getRequest<AuthRequest>().user).toBeUndefined();
    await expect(guard.canActivate(requestWithToken('invalid', 'publicRoute'))).resolves.toBe(true);
    expect(verify).not.toHaveBeenCalled();
    expect(findActiveSessionById).not.toHaveBeenCalled();
  });

  it('rejects a protected route without a token', async () => {
    const { guard, findActiveSessionById } = await setup();

    await expect(guard.canActivate(requestWithToken())).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(findActiveSessionById).not.toHaveBeenCalled();
  });

  it('attaches the active account profile for a valid token and session', async () => {
    const { guard, jwt, findActiveSessionById } = await setup();
    findActiveSessionById.mockResolvedValue({ ...session, user: row });
    const token = jwt.sign({ sub: userId, sid: sessionId }, { expiresIn: '15m' });

    const context = requestWithToken(token);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(findActiveSessionById).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(context.switchToHttp().getRequest<AuthRequest>().user).toEqual(profile);
  });

  it('rejects the token when no active account matches', async () => {
    const { guard, jwt, findActiveSessionById } = await setup();
    findActiveSessionById.mockResolvedValue({
      ...session,
      user: { ...row, deactivatedAt: new Date() },
    });
    const token = jwt.sign({ sub: userId, sid: sessionId }, { expiresIn: '15m' });

    const context = requestWithToken(token);
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(context.switchToHttp().getRequest<AuthRequest>().user).toBeUndefined();
  });

  it('rejects the token when its session is revoked or unknown', async () => {
    const { guard, jwt, findActiveSessionById } = await setup();
    findActiveSessionById.mockResolvedValue(null);
    const token = jwt.sign({ sub: userId, sid: sessionId }, { expiresIn: '15m' });

    await expect(guard.canActivate(requestWithToken(token))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects the token when its session belongs to another user', async () => {
    const { guard, jwt, findActiveSessionById } = await setup();
    findActiveSessionById.mockResolvedValue({
      ...session,
      userId: '019a8f00-0000-7000-8000-000000000006',
      user: row,
    });
    const token = jwt.sign({ sub: userId, sid: sessionId }, { expiresIn: '15m' });

    await expect(guard.canActivate(requestWithToken(token))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it.each([
    ['an expired token', { expiresIn: '-1s' }],
    ['a token signed with another secret', { expiresIn: '15m', secret: `${secret}-other` }],
    ['a token signed with another algorithm', { expiresIn: '15m', algorithm: 'HS512' }],
  ] as const)('rejects %s before looking up the account', async (_name, options) => {
    const { guard, jwt, findActiveSessionById } = await setup();
    const token = jwt.sign({ sub: userId }, options);

    await expect(guard.canActivate(requestWithToken(token))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(findActiveSessionById).not.toHaveBeenCalled();
  });

  it('rejects a signed token with no expiry before looking up the account', async () => {
    const { guard, jwt, findActiveSessionById } = await setup();
    const token = jwt.sign({ sub: userId });

    await expect(guard.canActivate(requestWithToken(token))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(findActiveSessionById).not.toHaveBeenCalled();
  });

  it('refuses an unconfirmed account on a protected route with auth.email_not_verified', async () => {
    const { guard, jwt, findActiveSessionById } = await setup();
    findActiveSessionById.mockResolvedValue({
      ...session,
      user: { ...row, emailVerifiedAt: null },
    });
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
    const { guard, jwt, findActiveSessionById } = await setup();
    findActiveSessionById.mockResolvedValue({
      ...session,
      user: { ...row, emailVerifiedAt: null },
    });
    const token = jwt.sign({ sub: userId, sid: sessionId }, { expiresIn: '15m' });

    const context = requestWithToken(token, 'unverifiedAllowedRoute');
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(context.switchToHttp().getRequest<AuthRequest>().user).toEqual({
      ...profile,
      emailVerified: false,
    });
  });

  it('answers an unconfirmed account on a platform route like a missing path (ADR-0007 §2)', async () => {
    const { guard, jwt, findActiveSessionById } = await setup();
    findActiveSessionById.mockResolvedValue({
      ...session,
      user: { ...row, emailVerifiedAt: null },
    });
    const token = jwt.sign({ sub: userId, sid: sessionId }, { expiresIn: '15m' });

    const context = requestWithToken(token, 'platformRoute');
    const refusal = await guard.canActivate(context).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(NotFoundException);
    expect((refusal as NotFoundException).getResponse()).toEqual(
      new NotFoundException('Cannot GET /api/admin/settings').getResponse(),
    );
    expect(context.switchToHttp().getRequest<AuthRequest>().user).toBeUndefined();
  });

  it('still answers 401 on a platform route without a session', async () => {
    const { guard } = await setup();

    await expect(
      guard.canActivate(requestWithToken(undefined, 'platformRoute')),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  describe('an impersonation session (UL-550, ADR-0007 §7.3)', () => {
    const impersonation = {
      id: '019a8f00-0000-7000-8000-0000000000a1',
      adminUserId: '019a8f00-0000-7000-8000-0000000000a2',
      parentSessionId: '019a8f00-0000-7000-8000-0000000000a3',
      endsAt: new Date('2026-12-10T10:30:00.000Z'),
    };

    function impersonatedRequest(token: string, method: string, path: string) {
      const request: AuthRequest = {
        headers: { authorization: `Bearer ${token}` },
        method,
        originalUrl: path,
        route: { path },
        params: {},
      };
      const context = {
        getHandler: () => TestController.prototype.protectedRoute,
        getClass: () => TestController,
        switchToHttp: () => ({ getRequest: () => request }),
      } as unknown as ExecutionContext;
      return { request, context };
    }

    async function impersonating() {
      const fixture = await setup();
      fixture.findActiveSessionById.mockResolvedValue({
        ...session,
        refreshTokenHash: null,
        impersonation: { ...impersonation, live: true },
        user: row,
      });
      const token = fixture.jwt.sign({ sub: userId, sid: sessionId }, { expiresIn: '15m' });
      return { ...fixture, token };
    }

    it('serves an allowed read and marks the request scope', async () => {
      const { guard, token, recordImpersonation } = await impersonating();
      const { context } = impersonatedRequest(token, 'GET', '/api/workspaces/:slug/projects');

      await ActorContext.run(async () => {
        await expect(guard.canActivate(context)).resolves.toBe(true);
        expect(ActorContext.impersonation()).toEqual(impersonation);
      });
      expect(recordImpersonation).not.toHaveBeenCalled();
    });

    it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
      'refuses %s with impersonation.read_only and journals the refusal',
      async (method) => {
        const { guard, token, recordImpersonation } = await impersonating();
        const { context } = impersonatedRequest(token, method, '/api/channels/:channelId/messages');

        await ActorContext.run(async () => {
          const error = await guard.canActivate(context).catch((e: unknown) => e);
          expect(error).toBeInstanceOf(HttpException);
          expect((error as HttpException).getStatus()).toBe(403);
          expect((error as HttpException).getResponse()).toMatchObject({
            code: 'impersonation.read_only',
          });
        });
        expect(recordImpersonation).toHaveBeenCalledWith(
          impersonation,
          userId,
          'refused',
          expect.objectContaining({ method, route: '/api/channels/:channelId/messages' }),
          'impersonation.read_only',
        );
      },
    );

    it.each(['/api/auth/me', '/api/auth/sessions', '/api/admin/audit', '/api/unknown/route'])(
      'refuses GET %s with impersonation.forbidden',
      async (path) => {
        const { guard, token, recordImpersonation } = await impersonating();
        const { context } = impersonatedRequest(token, 'GET', path);

        await ActorContext.run(async () => {
          const error = await guard.canActivate(context).catch((e: unknown) => e);
          expect((error as HttpException).getResponse()).toMatchObject({
            code: 'impersonation.forbidden',
          });
        });
        expect(recordImpersonation).toHaveBeenCalledOnce();
      },
    );

    it('lets the session stop itself', async () => {
      const { guard, token } = await impersonating();
      const { context } = impersonatedRequest(token, 'POST', '/api/auth/impersonation/stop');

      await ActorContext.run(async () => {
        await expect(guard.canActivate(context)).resolves.toBe(true);
      });
    });

    it('fails closed outside a request scope', async () => {
      const { guard, token } = await impersonating();
      const { context } = impersonatedRequest(token, 'GET', '/api/workspaces');

      await expect(guard.canActivate(context)).rejects.toThrow(/no request scope/);
    });
  });
});

import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { AccessTokenVerifier } from './access-token.verifier.js';
import { AuthRepository } from './auth.repository.js';
import { SessionRepository } from './session/session.repository.js';
import { SessionRevocationStore } from './session/session-revocation.store.js';

const secret = 'test-only-access-token-signing-secret';
const userId = '019a8f00-0000-7000-8000-000000000004';
const sessionId = '019a8f00-0000-7000-8000-000000000005';
const profile = {
  id: userId,
  name: 'Ada',
  email: 'ada@example.com',
  tz: 'Europe/Berlin',
  locale: null,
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

async function setup(configured: string | undefined = secret) {
  const jwt = new JwtService({ secret });
  const findUser = vi.fn<AuthRepository['findActiveById']>().mockResolvedValue(profile);
  const findSession = vi.fn<SessionRepository['findActiveById']>().mockResolvedValue(session);
  const isRevoked = vi.fn<SessionRevocationStore['isRevoked']>().mockResolvedValue(false);
  const moduleRef = await Test.createTestingModule({
    providers: [
      AccessTokenVerifier,
      { provide: JwtService, useValue: jwt },
      { provide: ConfigService, useValue: { get: () => configured } },
      { provide: AuthRepository, useValue: { findActiveById: findUser } },
      { provide: SessionRepository, useValue: { findActiveById: findSession } },
      { provide: SessionRevocationStore, useValue: { isRevoked } },
    ],
  }).compile();
  const token = (claims: object = { sub: userId, sid: sessionId }, options: object = {}) =>
    jwt.signAsync(claims, { expiresIn: '15m', ...options });
  return { verifier: moduleRef.get(AccessTokenVerifier), token, findUser, findSession, isRevoked };
}

describe('AccessTokenVerifier.verify', () => {
  it('returns the user and the session of a valid token', async () => {
    const { verifier, token, findSession, findUser } = await setup();

    await expect(verifier.verify(await token())).resolves.toEqual({ user: profile, sessionId });
    expect(findSession).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(findUser).toHaveBeenCalledExactlyOnceWith(userId);
  });
  it('rejects a session present in the revocation denylist without hitting the database', async () => {
    const { verifier, token, isRevoked, findSession, findUser } = await setup();
    isRevoked.mockResolvedValue(true);

    await expect(verifier.verify(await token())).resolves.toBeNull();
    expect(isRevoked).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(findSession).not.toHaveBeenCalled();
    expect(findUser).not.toHaveBeenCalled();
  });
  it('returns only the public profile fields of the user row', async () => {
    const { verifier, token, findUser } = await setup();
    findUser.mockResolvedValue({ ...profile, passwordHash: 'secret' } as typeof profile);

    const access = await verifier.verify(await token());
    expect(access?.user).toEqual(profile);
  });

  it.each([undefined, '', 'not-a-jwt'])('rejects %j without a lookup', async (value) => {
    const { verifier, findSession, findUser } = await setup();

    await expect(verifier.verify(value)).resolves.toBeNull();
    expect(findSession).not.toHaveBeenCalled();
    expect(findUser).not.toHaveBeenCalled();
  });

  it('rejects every token while the signing secret is not configured', async () => {
    const { verifier, token, findSession } = await setup('');

    await expect(verifier.verify(await token())).resolves.toBeNull();
    expect(findSession).not.toHaveBeenCalled();
  });

  it('rejects an expired token, a foreign signature and another algorithm', async () => {
    const { verifier, token, findSession } = await setup();
    const expired = await token({ sub: userId, sid: sessionId }, { expiresIn: '-1s' });
    const foreign = await token({ sub: userId, sid: sessionId }, { secret: 'another-secret' });
    const hs512 = await token({ sub: userId, sid: sessionId }, { algorithm: 'HS512' });

    for (const bad of [expired, foreign, hs512]) {
      await expect(verifier.verify(bad)).resolves.toBeNull();
    }
    expect(findSession).not.toHaveBeenCalled();
  });

  it('rejects claims that are not a user id and a session id', async () => {
    const { verifier, token, findSession } = await setup();

    for (const claims of [{ sub: userId }, { sid: sessionId }, { sub: 'ada', sid: sessionId }]) {
      await expect(verifier.verify(await token(claims))).resolves.toBeNull();
    }
    expect(findSession).not.toHaveBeenCalled();
  });

  it('rejects a revoked or expired session, and a session of another user', async () => {
    const { verifier, token, findSession, findUser } = await setup();

    findSession.mockResolvedValue(null);
    await expect(verifier.verify(await token())).resolves.toBeNull();
    findSession.mockResolvedValue({ ...session, userId: '019a8f00-0000-7000-8000-0000000000ff' });
    await expect(verifier.verify(await token())).resolves.toBeNull();
    expect(findUser).not.toHaveBeenCalled();
  });

  it('rejects a deactivated account', async () => {
    const { verifier, token, findUser } = await setup();
    findUser.mockResolvedValue(null);

    await expect(verifier.verify(await token())).resolves.toBeNull();
  });

  it('rejects, rather than answering null, when a lookup fails', async () => {
    const { verifier, token, findSession } = await setup();
    findSession.mockRejectedValue(new Error('db down'));

    await expect(verifier.verify(await token())).rejects.toThrow('db down');
  });
});

// Refusal paths of device sessions and refresh rotation (UL-141) on real Postgres: what a
// session row holds, and every way a refresh or access token must be turned away.
import { createHash } from 'node:crypto';
import {
  LoginResponseSchema,
  LogoutResponseSchema,
  RefreshResponseSchema,
  RegisterResponseSchema,
} from '@app/contracts';
import { JwtService } from '@nestjs/jwt';
import { afterAll, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { SessionRepository } from '../../src/modules/auth/session/session.repository.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const passwordBreach = vi
  .spyOn(PasswordBreachService.prototype, 'isBlocked')
  .mockResolvedValue(false);
afterAll(() => {
  passwordBreach.mockRestore();
});

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });
const jwt = new JwtService();
const password = 'example-passphrase';
const unauthorized = { statusCode: 401, code: 'auth.unauthorized', message: 'Unauthorized' };

interface SignedIn {
  userId: string;
  sid: string;
  accessToken: string;
  /** The raw refresh token, as the browser keeps it. */
  refreshToken: string;
  setCookie: string;
}

async function url(path: string, instance = 0): Promise<string> {
  return `${await stand.apps[instance]!.getUrl()}/api${path}`;
}

function refreshTokenOf(response: Response): string {
  const value = /(?:^|[;,] *)refresh_token=([^;]*)/.exec(response.headers.get('set-cookie') ?? '');
  if (!value?.[1]) throw new Error('Expected a refresh_token cookie');
  return decodeURIComponent(value[1]);
}

async function signUpAndIn(email: string, userAgent?: string): Promise<SignedIn> {
  const registration = await fetch(await url('/auth/register'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ada', email, password, confirmPassword: password }),
  });
  // A second sign-in of the same account answers 409 here, which is fine.
  const existing = await stand.prisma.user.findFirstOrThrow({ where: { email } });
  if (registration.status === 201) {
    expect(RegisterResponseSchema.parse(await registration.json()).id).toBe(existing.id);
  }

  const response = await fetch(await url('/auth/login'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(userAgent ? { 'user-agent': userAgent } : {}),
    },
    body: JSON.stringify({ email, password }),
  });
  expect(response.status).toBe(200);
  const { accessToken } = LoginResponseSchema.parse(await response.json());
  const { sid } = jwt.decode<{ sid: string }>(accessToken);
  return {
    userId: existing.id,
    sid,
    accessToken,
    refreshToken: refreshTokenOf(response),
    setCookie: response.headers.get('set-cookie') ?? '',
  };
}

async function refresh(cookie: string | undefined, instance = 0): Promise<Response> {
  return fetch(await url('/auth/refresh', instance), {
    method: 'POST',
    headers: cookie === undefined ? {} : { cookie },
  });
}

const asCookie = (token: string) => `refresh_token=${encodeURIComponent(token)}`;

async function me(bearer: string, instance = 0): Promise<Response> {
  return fetch(await url('/auth/me', instance), { headers: { authorization: `Bearer ${bearer}` } });
}

async function expectUnauthorized(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual(unauthorized);
}

/** A refused refresh also tells the browser to drop the cookie it sent. */
async function expectRefreshRefused(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual(unauthorized);
  const setCookie = response.headers.get('set-cookie') ?? '';
  expect(setCookie).toMatch(/^refresh_token=;/);
  expect(setCookie).toContain('Max-Age=0');
  expect(setCookie).toContain('Path=/api/auth');
}

function signRefresh(claims: Record<string, unknown>, secret = process.env.JWT_REFRESH_SECRET!) {
  return jwt.sign(claims, { secret, algorithm: 'HS256' });
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const inAWeek = () => Math.floor((Date.now() + WEEK_MS) / 1000);

it('logs out only the session identified by the refresh cookie', async () => {
  const laptop = await signUpAndIn('ada@example.com');
  const phone = await signUpAndIn('ada@example.com');
  expect(laptop.sid).not.toBe(phone.sid);

  const logout = await fetch(await url('/auth/logout'), {
    method: 'POST',
    headers: { cookie: asCookie(laptop.refreshToken) },
  });
  expect(logout.status).toBe(200);
  expect(LogoutResponseSchema.parse(await logout.json())).toEqual({});
  const setCookie = logout.headers.get('set-cookie') ?? '';
  expect(setCookie).toMatch(/^refresh_token=;/);
  expect(setCookie).toContain('Max-Age=0');
  expect(setCookie).toContain('Path=/api/auth');

  const revoked = await stand.prisma.session.findUniqueOrThrow({ where: { id: laptop.sid } });
  expect(revoked.revokedAt).toBeInstanceOf(Date);
  await expectUnauthorized(await me(laptop.accessToken, 1));
  await expectRefreshRefused(await refresh(asCookie(laptop.refreshToken), 1));
  expect((await me(phone.accessToken, 1)).status).toBe(200);
  expect((await refresh(asCookie(phone.refreshToken), 1)).status).toBe(200);
});

it('ends the session on logout with a refresh cookie that a rotation already replaced', async () => {
  // The browser can still hold the previous cookie when the answer to a refresh was lost.
  const signedIn = await signUpAndIn('ada@example.com');
  const rotated = await refresh(asCookie(signedIn.refreshToken));
  expect(rotated.status).toBe(200);
  const current = RefreshResponseSchema.parse(await rotated.json());

  const logout = await fetch(await url('/auth/logout'), {
    method: 'POST',
    headers: { cookie: asCookie(signedIn.refreshToken) },
  });
  expect(logout.status).toBe(200);
  expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');

  const session = await stand.prisma.session.findUniqueOrThrow({ where: { id: signedIn.sid } });
  expect(session.revokedAt).toBeInstanceOf(Date);
  await expectUnauthorized(await me(current.accessToken, 1));
  await expectRefreshRefused(await refresh(asCookie(refreshTokenOf(rotated)), 1));
});

it('answers 200 and clears the cookie on logout with nothing to end', async () => {
  const other = await signUpAndIn('ada@example.com');
  const ended = await signUpAndIn('ada@example.com');
  const cookies = [
    undefined,
    'refresh_token=not-a-jwt',
    asCookie(signRefresh({ sub: other.userId, sid: other.sid, exp: inAWeek() }, 'x'.repeat(40))),
    // A token of this server for another user's id must not end that user's session.
    asCookie(signRefresh({ sub: crypto.randomUUID(), sid: other.sid, exp: inAWeek() })),
    asCookie(ended.refreshToken),
    asCookie(ended.refreshToken),
  ];
  for (const cookie of cookies) {
    const logout = await fetch(await url('/auth/logout', 1), {
      method: 'POST',
      headers: cookie === undefined ? {} : { cookie },
    });
    expect(logout.status).toBe(200);
    expect(await logout.json()).toEqual({});
    const setCookie = logout.headers.get('set-cookie') ?? '';
    expect(setCookie).toBe('refresh_token=; HttpOnly; SameSite=Strict; Path=/api/auth; Max-Age=0');
  }

  const first = await stand.prisma.session.findUniqueOrThrow({ where: { id: ended.sid } });
  expect(first.revokedAt).toBeInstanceOf(Date);
  expect((await me(other.accessToken)).status).toBe(200);
  expect((await refresh(asCookie(other.refreshToken))).status).toBe(200);
});

it('keeps only the hash of the refresh token and sends it in a closed cookie', async () => {
  const signedIn = await signUpAndIn(
    'ada@example.com',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  );

  const row = await stand.prisma.session.findUniqueOrThrow({ where: { id: signedIn.sid } });
  expect(row).toMatchObject({
    userId: signedIn.userId,
    browser: 'Safari 17',
    os: 'macOS 10.15',
    revokedAt: null,
    refreshTokenHash: createHash('sha256').update(signedIn.refreshToken).digest('hex'),
  });
  expect(JSON.stringify(row)).not.toContain(signedIn.refreshToken);
  expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);

  // UL-545: the cookie lasts the longest refresh TTL the setting allows (90 days); the session row
  // decides the real end, so a shorter `session.refresh_ttl_days` needs no new cookie.
  for (const flag of ['HttpOnly', 'SameSite=Strict', 'Path=/api/auth', 'Max-Age=7776000']) {
    expect(signedIn.setCookie).toContain(flag);
  }

  const rotated = await refresh(asCookie(signedIn.refreshToken), 1);
  expect(rotated.status).toBe(200);
  const body: unknown = await rotated.json();
  expect(body).toEqual(RefreshResponseSchema.parse(body));
  const rotatedCookie = rotated.headers.get('set-cookie') ?? '';
  // UL-545: the cookie lasts the longest refresh TTL the setting allows (90 days); the session row
  // decides the real end, so a shorter `session.refresh_ttl_days` needs no new cookie.
  for (const flag of ['HttpOnly', 'SameSite=Strict', 'Path=/api/auth', 'Max-Age=7776000']) {
    expect(rotatedCookie).toContain(flag);
  }
  const next = refreshTokenOf(rotated);
  expect(next).not.toBe(signedIn.refreshToken);
  const after = await stand.prisma.session.findUniqueOrThrow({ where: { id: signedIn.sid } });
  expect(after.refreshTokenHash).toBe(createHash('sha256').update(next).digest('hex'));
});

it('refuses a refresh with no cookie, a broken cookie or a token signed by another key', async () => {
  const signedIn = await signUpAndIn('ada@example.com');

  await expectRefreshRefused(await refresh(undefined));
  await expectRefreshRefused(await refresh('refresh_token='));
  await expectRefreshRefused(await refresh('refresh_token=%'));
  await expectRefreshRefused(await refresh('refresh_token=not-a-token'));
  await expectRefreshRefused(await refresh(asCookie(`${signedIn.refreshToken}x`)));
  // An access token is not a refresh token.
  await expectRefreshRefused(await refresh(asCookie(signedIn.accessToken)));
  await expectRefreshRefused(
    await refresh(
      asCookie(
        signRefresh(
          { sub: signedIn.userId, sid: signedIn.sid, exp: inAWeek() },
          'some-other-signing-secret-of-enough-length',
        ),
      ),
    ),
  );
  await expectRefreshRefused(
    await refresh(
      asCookie(
        signRefresh({
          sub: signedIn.userId,
          sid: signedIn.sid,
          exp: Math.floor(Date.now() / 1000) - 60,
        }),
      ),
    ),
  );

  // None of the above is a reuse of a spent token: the session is alive and untouched.
  const row = await stand.prisma.session.findUniqueOrThrow({ where: { id: signedIn.sid } });
  expect(row.revokedAt).toBeNull();
  expect((await refresh(asCookie(signedIn.refreshToken))).status).toBe(200);
});

it('refuses a refresh token and a token without a session as access tokens', async () => {
  const signedIn = await signUpAndIn('ada@example.com');

  await expectUnauthorized(await me(signedIn.refreshToken));
  // The shape issued before sessions existed.
  const sessionless = jwt.sign(
    { sub: signedIn.userId },
    { secret: process.env.JWT_ACCESS_SECRET!, algorithm: 'HS256', expiresIn: '15m' },
  );
  await expectUnauthorized(await me(sessionless));
  expect((await me(signedIn.accessToken)).status).toBe(200);
});

it('ends both tokens of a revoked session at once and leaves the other device alone', async () => {
  const laptop = await signUpAndIn('ada@example.com');
  const phone = await signUpAndIn('ada@example.com');
  expect(phone.sid).not.toBe(laptop.sid);

  await stand.prisma.session.update({
    where: { id: laptop.sid },
    data: { revokedAt: new Date() },
  });

  await expectUnauthorized(await me(laptop.accessToken, 0));
  await expectUnauthorized(await me(laptop.accessToken, 1));
  await expectRefreshRefused(await refresh(asCookie(laptop.refreshToken), 1));
  expect((await me(phone.accessToken)).status).toBe(200);
  expect((await refresh(asCookie(phone.refreshToken))).status).toBe(200);
});

it('ends both tokens when the session has expired', async () => {
  const signedIn = await signUpAndIn('ada@example.com');
  const expiresAt = new Date(Date.now() - 1000);
  await stand.prisma.session.update({ where: { id: signedIn.sid }, data: { expiresAt } });

  await expectUnauthorized(await me(signedIn.accessToken));
  await expectRefreshRefused(await refresh(asCookie(signedIn.refreshToken)));
  // UL-874: a refresh extends a live session only.
  const row = await stand.prisma.session.findUniqueOrThrow({ where: { id: signedIn.sid } });
  expect(row.expiresAt).toEqual(expiresAt);
});

it('counts the life of a session from its last refresh, not from the sign-in (UL-874)', async () => {
  const signedIn = await signUpAndIn('ada@example.com');
  const other = await signUpAndIn('ada@example.com');
  // Signed in almost seven days ago: one hour is left.
  const anHourLeft = new Date(Date.now() + 60 * 60 * 1000);
  await stand.prisma.session.updateMany({ data: { expiresAt: anHourLeft } });

  const before = Date.now();
  const refreshed = await refresh(asCookie(signedIn.refreshToken), 1);
  expect(refreshed.status).toBe(200);

  const row = await stand.prisma.session.findUniqueOrThrow({ where: { id: signedIn.sid } });
  expect(row.expiresAt.getTime()).toBeGreaterThanOrEqual(before + WEEK_MS);
  expect(row.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + WEEK_MS);
  const { exp } = jwt.decode<{ exp: number }>(refreshTokenOf(refreshed));
  expect(exp).toBe(Math.floor(row.expiresAt.getTime() / 1000));
  // The device that was not used keeps its own end.
  const unused = await stand.prisma.session.findUniqueOrThrow({ where: { id: other.sid } });
  expect(unused.expiresAt).toEqual(anHourLeft);
});

it('does not revive a session whose revoke commits while its refresh waits (UL-874)', async () => {
  const signedIn = await signUpAndIn('ada@example.com');
  const { expiresAt } = await stand.prisma.session.findUniqueOrThrow({
    where: { id: signedIn.sid },
  });
  const revokedAt = new Date();

  const { refreshed } = await stand.prisma.$transaction(
    async (tx) => {
      const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx.session.update({ where: { id: signedIn.sid }, data: { revokedAt } });
      // It still reads the session as live, then its UPDATE queues behind the revoke.
      const pending = refresh(asCookie(signedIn.refreshToken), 1);
      pending.catch(() => undefined);
      await waitFor(async () => {
        const blocked = await stand.prisma.$queryRaw<unknown[]>`
          SELECT pid FROM pg_stat_activity WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))`;
        expect(blocked).toHaveLength(1);
      });
      // Wrapped: returning the promise itself would wait for it inside the transaction.
      return { refreshed: pending };
    },
    { timeout: LOCK_HOLD_TIMEOUT_MS },
  );

  await expectRefreshRefused(await refreshed);
  const row = await stand.prisma.session.findUniqueOrThrow({ where: { id: signedIn.sid } });
  expect(row).toMatchObject({ revokedAt, expiresAt });
});

it.each(['the rotation', 'the retry window'])(
  'does not revive through %s a session that expires while it waits for the row (UL-874)',
  async (path) => {
    const { userId } = await signUpAndIn('ada@example.com');
    const repository = new SessionRepository(stand.prisma as unknown as PrismaService);
    const now = new Date();
    const inWeek = new Date(now.getTime() + WEEK_MS);
    // Long enough to queue on the lock while the session is still live.
    const expiresAt = new Date(now.getTime() + 3_000);
    const { id } = await stand.prisma.session.create({
      data: {
        userId,
        client: 'IOS',
        refreshTokenHash: 'current',
        previousRefreshTokenHash: 'previous',
        refreshRotatedAt: now,
        expiresAt,
      },
    });

    const { rotated } = await stand.prisma.$transaction(
      async (tx) => {
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        // Locked and left unchanged, as a push registration does: Postgres does not evaluate the
        // WHERE of a waiting UPDATE again then.
        await tx.$queryRaw`SELECT 1 FROM sessions WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
        const pending =
          path === 'the rotation'
            ? repository.rotateRefreshToken(id, 'current', 'next', now, inWeek)
            : repository.rotateWithinGrace(id, 'previous', 'next', now, now, inWeek);
        pending.catch(() => undefined);
        await waitFor(async () => {
          const [state] = await stand.prisma.$queryRaw<{ queued: boolean; live: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                           WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))) AS queued,
                   expires_at > clock_timestamp() AS live
            FROM sessions WHERE id = ${id}::uuid`;
          expect(state).toEqual({ queued: true, live: true });
        });
        await waitFor(async () => {
          const [state] = await stand.prisma.$queryRaw<{ live: boolean }[]>`
            SELECT expires_at > clock_timestamp() AS live FROM sessions WHERE id = ${id}::uuid`;
          expect(state).toEqual({ live: false });
        });
        // Wrapped: returning the promise itself would wait for it inside the transaction.
        return { rotated: pending };
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );

    await expect(rotated).resolves.toBe(false);
    const row = await stand.prisma.session.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ refreshTokenHash: 'current', expiresAt });
  },
);

it('refuses to refresh for a deactivated account', async () => {
  const signedIn = await signUpAndIn('ada@example.com');
  await stand.prisma.user.update({
    where: { id: signedIn.userId },
    data: { deactivatedAt: new Date() },
  });

  await expectRefreshRefused(await refresh(asCookie(signedIn.refreshToken)));
  await expectUnauthorized(await me(signedIn.accessToken));
});

it("refuses a token that names another user's session and leaves that session alive", async () => {
  const victim = await signUpAndIn('ada@example.com');
  const other = await signUpAndIn('grace@example.com');

  const forged = signRefresh({ sub: other.userId, sid: victim.sid, exp: inAWeek() });
  await expectRefreshRefused(await refresh(asCookie(forged)));

  const row = await stand.prisma.session.findUniqueOrThrow({ where: { id: victim.sid } });
  expect(row.revokedAt).toBeNull();
  expect((await me(victim.accessToken)).status).toBe(200);
  expect((await refresh(asCookie(victim.refreshToken))).status).toBe(200);
});

it('marks the session as ended when a spent refresh token comes back', async () => {
  const signedIn = await signUpAndIn('ada@example.com');
  const first = await refresh(asCookie(signedIn.refreshToken));
  expect(first.status).toBe(200);
  const { accessToken: fresh } = RefreshResponseSchema.parse(await first.json());

  await expectRefreshRefused(await refresh(asCookie(signedIn.refreshToken), 1));

  const row = await stand.prisma.session.findUniqueOrThrow({ where: { id: signedIn.sid } });
  expect(row.revokedAt).toBeInstanceOf(Date);
  // The thief and the owner both lose the session: tokens issued before and after the rotation.
  await expectUnauthorized(await me(signedIn.accessToken));
  await expectUnauthorized(await me(fresh));
  await expectRefreshRefused(await refresh(asCookie(refreshTokenOf(first))));
});

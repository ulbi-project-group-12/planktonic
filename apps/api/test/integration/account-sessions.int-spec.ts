// The "Devices" endpoints (UL-157) on real Postgres and Redis, with two api replicas: a user lists
// and ends only their own sessions, and an ended session loses its access token, its refresh token
// and its open sockets on both replicas at once.
import { randomUUID } from 'node:crypto';
import {
  AuthSessionNotFoundResponseSchema,
  AuthSessionsResponseSchema,
  LoginResponseSchema,
  RevokeOtherAuthSessionsResponseSchema,
} from '@app/contracts';
import { JwtService } from '@nestjs/jwt';
import type { Socket } from 'socket.io-client';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { RealtimeService } from '../../src/modules/realtime/realtime.service.js';
import { keptByRecheck } from './support/recheck.js';
import { useStand } from './support/stand.js';
import { caseTimeout } from './support/wait.js';

const passwordBreach = vi
  .spyOn(PasswordBreachService.prototype, 'isBlocked')
  .mockResolvedValue(false);
// The timer could close the socket that one test below leaves open with an ended session.
const sessionCheck = vi
  .spyOn(RealtimeService.prototype, 'startSessionCheck')
  .mockReturnValue(undefined);
afterAll(() => {
  passwordBreach.mockRestore();
  sessionCheck.mockRestore();
});

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const jwt = new JwtService();
const password = 'example-passphrase';
const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

interface Device {
  userId: string;
  sid: string;
  accessToken: string;
  refreshCookie: string;
}

async function url(path: string, instance = 0): Promise<string> {
  return `${await stand.apps[instance]!.getUrl()}/api${path}`;
}

async function register(email: string): Promise<void> {
  const response = await fetch(await url('/auth/register'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ada', email, password, confirmPassword: password }),
  });
  expect(response.status).toBe(201);
  // As if the registration letter was confirmed (UL-158): an unconfirmed account gets 403 from
  // these endpoints and no socket, which is not what this file tests.
  await stand.prisma.user.updateMany({ where: { email }, data: { emailVerifiedAt: new Date() } });
}

/** A real sign-in: a session row, its access token and the refresh cookie the browser keeps. */
async function signIn(email: string, userAgent = CHROME): Promise<Device> {
  const response = await fetch(await url('/auth/login'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': userAgent },
    body: JSON.stringify({ email, password }),
  });
  expect(response.status).toBe(200);
  const { accessToken } = LoginResponseSchema.parse(await response.json());
  const { sid, sub } = jwt.decode<{ sid: string; sub: string }>(accessToken);
  const value = /(?:^|[;,] *)refresh_token=([^;]*)/.exec(response.headers.get('set-cookie') ?? '');
  if (!value?.[1]) throw new Error('Expected a refresh_token cookie');
  return { userId: sub, sid, accessToken, refreshCookie: `refresh_token=${value[1]}` };
}

async function call(device: Device, method: string, path: string, instance = 0) {
  return fetch(await url(path, instance), {
    method,
    headers: { authorization: `Bearer ${device.accessToken}` },
  });
}

async function refresh(device: Device, instance = 0): Promise<Response> {
  return fetch(await url('/auth/refresh', instance), {
    method: 'POST',
    headers: { cookie: device.refreshCookie },
  });
}

function closedByServer(client: Socket): Promise<string> {
  return new Promise((resolve) => {
    client.once('disconnect', resolve);
  });
}

/** Ends with the socket still open: nothing disconnected it within a short wait. */
async function expectStillConnected(client: Socket): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(client.connected).toBe(true);
}

describe('GET /api/auth/sessions', () => {
  it("lists the caller's active sessions only, with no secret fields", async () => {
    await register('ada@example.com');
    await register('eve@example.com');
    const laptop = await signIn('ada@example.com');
    const phone = await signIn(
      'ada@example.com',
      'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0',
    );
    const ended = await signIn('ada@example.com');
    const expired = await signIn('ada@example.com');
    const eve = await signIn('eve@example.com');
    await stand.prisma.session.update({
      where: { id: ended.sid },
      data: { revokedAt: new Date() },
    });
    await stand.prisma.session.update({
      where: { id: expired.sid },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    const response = await call(laptop, 'GET', '/auth/sessions', 1);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>[];
    const sessions = AuthSessionsResponseSchema.parse(body);

    expect(sessions.map((session) => session.id).sort()).toEqual([laptop.sid, phone.sid].sort());
    expect(sessions.find((session) => session.isCurrent)?.id).toBe(laptop.sid);
    expect(sessions.filter((session) => session.isCurrent)).toHaveLength(1);
    expect(sessions.find((session) => session.id === phone.sid)).toMatchObject({
      browser: 'Firefox 132',
      os: 'Linux',
    });
    expect(sessions.map((session) => session.id)).not.toContain(eve.sid);
    // Exactly the contract's fields: no refresh-token hash, raw User-Agent, IP or user id.
    for (const row of body) {
      expect(Object.keys(row).sort()).toEqual(
        ['browser', 'id', 'isCurrent', 'lastActiveAt', 'os', 'signedInAt'].sort(),
      );
    }
  });
});

describe('DELETE /api/auth/sessions/:sessionId', () => {
  it("cannot reach another user's session: the same 404 as an unknown id, and nothing changes", async () => {
    await register('ada@example.com');
    await register('eve@example.com');
    const ada = await signIn('ada@example.com');
    const eve = await signIn('eve@example.com');

    const foreign = await call(eve, 'DELETE', `/auth/sessions/${ada.sid}`);
    const unknown = await call(eve, 'DELETE', `/auth/sessions/${randomUUID()}`);
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    const foreignBody = AuthSessionNotFoundResponseSchema.parse(await foreign.json());
    expect(AuthSessionNotFoundResponseSchema.parse(await unknown.json())).toEqual(foreignBody);

    const row = await stand.prisma.session.findUniqueOrThrow({ where: { id: ada.sid } });
    expect(row.revokedAt).toBeNull();
    expect((await call(ada, 'GET', '/auth/me', 1)).status).toBe(200);
    expect((await refresh(ada, 1)).status).toBe(200);
  });

  it('ends the session on both replicas at once: access, refresh and open sockets', async () => {
    await register('ada@example.com');
    const laptop = await signIn('ada@example.com');
    const phone = await signIn('ada@example.com');
    const phoneOnOne = await stand.connect(stand.apps[0]!, 'phone here', {
      token: phone.accessToken,
    });
    const phoneOnTwo = await stand.connect(stand.apps[1]!, 'phone there', {
      token: phone.accessToken,
    });
    const laptopSocket = await stand.connect(stand.apps[1]!, 'laptop', {
      token: laptop.accessToken,
    });
    const gone = [phoneOnOne, phoneOnTwo].map(closedByServer);

    const revoke = await call(laptop, 'DELETE', `/auth/sessions/${phone.sid}`, 0);
    expect(revoke.status).toBe(200);
    expect(await revoke.json()).toEqual({});

    expect(await Promise.all(gone)).toEqual(['io server disconnect', 'io server disconnect']);
    // The very next request on the other replica is refused: no cache, no grace period.
    expect((await call(phone, 'GET', '/auth/me', 1)).status).toBe(401);
    expect((await refresh(phone, 1)).status).toBe(401);
    expect((await refresh(phone, 0)).status).toBe(401);

    expect((await call(laptop, 'GET', '/auth/me', 1)).status).toBe(200);
    await expectStillConnected(laptopSocket);

    // Ending it again is a 404, as for a session that never existed.
    expect((await call(laptop, 'DELETE', `/auth/sessions/${phone.sid}`, 1)).status).toBe(404);
  });

  it('refuses to end the current session, which stays signed in', async () => {
    await register('ada@example.com');
    const laptop = await signIn('ada@example.com');

    // Postgres matches a uuid in any letter case: the upper-case id is the same session.
    for (const id of [laptop.sid, laptop.sid.toUpperCase()]) {
      const response = await call(laptop, 'DELETE', `/auth/sessions/${id}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ statusCode: 400, code: 'request.invalid' });
    }

    expect((await call(laptop, 'GET', '/auth/me', 1)).status).toBe(200);
    expect((await refresh(laptop, 1)).status).toBe(200);
  });

  it('cannot be called with a token of an ended session', async () => {
    await register('ada@example.com');
    const laptop = await signIn('ada@example.com');
    const phone = await signIn('ada@example.com');
    await stand.prisma.session.update({
      where: { id: laptop.sid },
      data: { revokedAt: new Date() },
    });

    expect((await call(laptop, 'DELETE', `/auth/sessions/${phone.sid}`)).status).toBe(401);
    expect((await call(laptop, 'DELETE', '/auth/sessions')).status).toBe(401);
    const row = await stand.prisma.session.findUniqueOrThrow({ where: { id: phone.sid } });
    expect(row.revokedAt).toBeNull();
  });
});

describe('DELETE /api/auth/sessions', () => {
  it("ends every other active session of the caller and keeps the current one and other users'", async () => {
    await register('ada@example.com');
    await register('eve@example.com');
    const laptop = await signIn('ada@example.com');
    const phone = await signIn('ada@example.com');
    const tablet = await signIn('ada@example.com');
    const ended = await signIn('ada@example.com');
    const eve = await signIn('eve@example.com');
    const endedAt = new Date('2026-01-01T00:00:00.000Z');
    await stand.prisma.session.update({ where: { id: ended.sid }, data: { revokedAt: endedAt } });
    const phoneSocket = await stand.connect(stand.apps[1]!, 'phone', { token: phone.accessToken });
    const laptopSocket = await stand.connect(stand.apps[0]!, 'laptop', {
      token: laptop.accessToken,
    });
    const eveSocket = await stand.connect(stand.apps[1]!, 'eve', { token: eve.accessToken });
    const phoneGone = closedByServer(phoneSocket);

    const response = await call(laptop, 'DELETE', '/auth/sessions', 0);
    expect(response.status).toBe(200);
    // Only what this call ended: the session revoked before is not counted again.
    expect(RevokeOtherAuthSessionsResponseSchema.parse(await response.json())).toEqual({
      revokedCount: 2,
    });

    expect(await phoneGone).toBe('io server disconnect');
    for (const device of [phone, tablet]) {
      expect((await call(device, 'GET', '/auth/me', 1)).status).toBe(401);
      expect((await refresh(device, 1)).status).toBe(401);
    }
    expect(
      (await stand.prisma.session.findUniqueOrThrow({ where: { id: ended.sid } })).revokedAt,
    ).toEqual(endedAt);

    expect((await call(laptop, 'GET', '/auth/me', 1)).status).toBe(200);
    expect((await call(eve, 'GET', '/auth/me', 1)).status).toBe(200);
    await expectStillConnected(laptopSocket);
    expect(eveSocket.connected).toBe(true);

    const again = await call(laptop, 'DELETE', '/auth/sessions', 1);
    expect(await again.json()).toEqual({ revokedCount: 0 });
  });

  it(
    'drops the sockets that an earlier call ended but died before disconnecting',
    async () => {
      await register('ada@example.com');
      const laptop = await signIn('ada@example.com');
      const phone = await signIn('ada@example.com');
      const phoneSocket = await stand.connect(stand.apps[1]!, 'phone', {
        token: phone.accessToken,
      });
      await keptByRecheck(stand.apps[1]!, phoneSocket);
      // What a crash between the commit and the disconnects leaves: the row revoked, the socket open.
      await stand.prisma.session.update({
        where: { id: phone.sid },
        data: { revokedAt: new Date() },
      });
      await expectStillConnected(phoneSocket);
      const phoneGone = closedByServer(phoneSocket);

      const retry = await call(laptop, 'DELETE', '/auth/sessions', 0);
      expect(await retry.json()).toEqual({ revokedCount: 0 });
      expect(await phoneGone).toBe('io server disconnect');
    },
    caseTimeout(2),
  );
});

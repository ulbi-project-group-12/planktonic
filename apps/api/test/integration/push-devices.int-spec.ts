// Push devices of the native apps (UL-496) on real Postgres: a signed-in app registers its token,
// repeating it only refreshes lastSeenAt, a token belongs to one install and one account, and the
// device goes away with its session however the session ends (sign-out, a revoke from the
// "Devices" screen) through the push_devices_drop_on_session_revoke trigger.
import {
  LoginResponseSchema,
  PushDeviceNotFoundResponseSchema,
  PushDeviceSchema,
} from '@app/contracts';
import { JwtService } from '@nestjs/jwt';
import { afterAll, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { PushDevicesRepository } from '../../src/modules/push-devices/push-devices.repository.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const passwordBreach = vi
  .spyOn(PasswordBreachService.prototype, 'isBlocked')
  .mockResolvedValue(false);
afterAll(() => {
  passwordBreach.mockRestore();
});

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const jwt = new JwtService();
const password = 'example-passphrase';
/** A native request also names its version (UL-493); the stand sets no minimum, so any passes. */
const native = { 'x-client': 'ios', 'x-app-version': '1.0.0' };
const APNS_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

interface App {
  userId: string;
  sid: string;
  accessToken: string;
  refreshToken: string;
}

async function url(path: string): Promise<string> {
  return `${await stand.apps[0]!.getUrl()}/api${path}`;
}

async function register(email: string): Promise<void> {
  const response = await fetch(await url('/auth/register'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ada', email, password, confirmPassword: password }),
  });
  expect(response.status).toBe(201);
  // As if the registration letter was confirmed (UL-158): an unconfirmed account gets 403.
  await stand.prisma.user.updateMany({ where: { email }, data: { emailVerifiedAt: new Date() } });
}

async function signIn(email: string): Promise<App> {
  const response = await fetch(await url('/auth/login'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...native },
    body: JSON.stringify({ email, password }),
  });
  expect(response.status).toBe(200);
  const body = LoginResponseSchema.parse(await response.json());
  const { sid, sub } = jwt.decode<{ sid: string; sub: string }>(body.accessToken);
  return { userId: sub, sid, accessToken: body.accessToken, refreshToken: body.refreshToken! };
}

async function registerDevice(
  app: App,
  body: Record<string, unknown> = { platform: 'ios', token: APNS_TOKEN, appVersion: '1.0.0' },
): Promise<Response> {
  return fetch(await url('/me/push-devices'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${app.accessToken}`,
      ...native,
    },
    body: JSON.stringify(body),
  });
}

async function removeDevice(app: App, id: string): Promise<Response> {
  return fetch(await url(`/me/push-devices/${id}`), {
    method: 'DELETE',
    headers: { authorization: `Bearer ${app.accessToken}`, ...native },
  });
}

function devices() {
  return stand.prisma.pushDevice.findMany({ orderBy: { createdAt: 'asc' } });
}

it('registers the token for the current session and refreshes lastSeenAt on every repeat', async () => {
  await register('ada@example.com');
  const app = await signIn('ada@example.com');

  const first = await registerDevice(app);
  expect(first.status).toBe(200);
  const raw: unknown = await first.json();
  // On the raw body: the schema parse below would strip a leaked token.
  expect(raw).not.toHaveProperty('token');
  const created = PushDeviceSchema.parse(raw);
  expect(created).toMatchObject({ platform: 'ios', appVersion: '1.0.0' });

  const again = await registerDevice(app, {
    platform: 'ios',
    token: APNS_TOKEN,
    appVersion: '1.1.0',
  });
  expect(again.status).toBe(200);
  const repeated = PushDeviceSchema.parse(await again.json());
  expect(repeated.id).toBe(created.id);
  expect(repeated.registeredAt).toBe(created.registeredAt);
  expect(repeated.appVersion).toBe('1.1.0');
  expect(Date.parse(repeated.lastSeenAt)).toBeGreaterThanOrEqual(Date.parse(created.lastSeenAt));

  const rows = await devices();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    userId: app.userId,
    sessionId: app.sid,
    platform: 'IOS',
    token: APNS_TOKEN,
    appVersion: '1.1.0',
  });
});

it('keeps one token per session: a new token from the push service replaces the old one', async () => {
  await register('ada@example.com');
  const app = await signIn('ada@example.com');

  expect((await registerDevice(app)).status).toBe(200);
  expect(
    (await registerDevice(app, { platform: 'ios', token: 'b'.repeat(64), appVersion: '1.0.0' }))
      .status,
  ).toBe(200);

  expect((await devices()).map((row) => row.token)).toEqual(['b'.repeat(64)]);
});

it('moves a token to the account that signed in on the install last', async () => {
  await register('ada@example.com');
  await register('bob@example.com');
  const ada = await signIn('ada@example.com');
  const bob = await signIn('bob@example.com');

  const adaDevice = PushDeviceSchema.parse(await (await registerDevice(ada)).json());
  const bobDevice = PushDeviceSchema.parse(await (await registerDevice(bob)).json());

  // Same row, now Bob's, and counted as a new registration.
  expect(bobDevice.id).toBe(adaDevice.id);
  expect(Date.parse(bobDevice.registeredAt)).toBeGreaterThanOrEqual(
    Date.parse(adaDevice.registeredAt),
  );
  const rows = await devices();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ userId: bob.userId, sessionId: bob.sid });
});

it('drops the device when the app signs out', async () => {
  await register('ada@example.com');
  const app = await signIn('ada@example.com');
  expect((await registerDevice(app)).status).toBe(200);

  const logout = await fetch(await url('/auth/logout'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...native },
    body: JSON.stringify({ refreshToken: app.refreshToken }),
  });
  expect(logout.status).toBe(200);

  expect(await devices()).toEqual([]);
});

it('drops the device when its session is revoked from another one, and only that device', async () => {
  await register('ada@example.com');
  const phone = await signIn('ada@example.com');
  const tablet = await signIn('ada@example.com');
  expect((await registerDevice(phone)).status).toBe(200);
  expect(
    (await registerDevice(tablet, { platform: 'ios', token: 'c'.repeat(64), appVersion: '1.0.0' }))
      .status,
  ).toBe(200);

  const revoke = await fetch(await url(`/auth/sessions/${phone.sid}`), {
    method: 'DELETE',
    headers: { authorization: `Bearer ${tablet.accessToken}`, ...native },
  });
  expect(revoke.status).toBe(200);

  const rows = await devices();
  expect(rows.map((row) => row.sessionId)).toEqual([tablet.sid]);
});

it('drops devices of every session a bulk revoke ends, from any code path', async () => {
  await register('ada@example.com');
  const app = await signIn('ada@example.com');
  expect((await registerDevice(app)).status).toBe(200);

  // A revoke the api does not route through the "Devices" screen (a password change, reuse
  // detection): the trigger still catches it.
  await stand.prisma.session.updateMany({
    where: { userId: app.userId },
    data: { revokedAt: new Date() },
  });

  expect(await devices()).toEqual([]);
});

it('refuses to register for a session that has already ended', async () => {
  await register('ada@example.com');
  const app = await signIn('ada@example.com');
  await stand.prisma.session.update({ where: { id: app.sid }, data: { revokedAt: new Date() } });

  // The auth guard turns an ended session away before the handler; the handler's own 403 only
  // covers a revoke that lands between the guard and the insert.
  expect((await registerDevice(app)).status).toBe(401);
  expect(await devices()).toEqual([]);
});

/**
 * Registers the app's device while another transaction holds a lock it needs: `lock` takes the
 * lock, `then` runs once the registration waits for it.
 */
async function registerWhileLocked(
  app: App,
  lock: (tx: Prisma.TransactionClient) => Promise<unknown>,
  then: (tx: Prisma.TransactionClient) => Promise<unknown>,
) {
  const repository = new PushDevicesRepository(stand.prisma as unknown as PrismaService);
  const { registered } = await stand.prisma.$transaction(
    async (tx) => {
      await lock(tx);
      const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      const registration = repository.register({
        userId: app.userId,
        sessionId: app.sid,
        platform: 'IOS',
        token: APNS_TOKEN,
        appVersion: '1.0.0',
        now: new Date(),
      });
      registration.catch(() => undefined);
      await waitFor(async () => {
        const blocked = await stand.prisma.$queryRaw<unknown[]>`
          SELECT pid FROM pg_stat_activity WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))`;
        expect(blocked).toHaveLength(1);
      });
      await then(tx);
      // Wrapped: returning the promise itself would wait for it inside the transaction.
      return { registered: registration };
    },
    { timeout: LOCK_HOLD_TIMEOUT_MS },
  );
  return registered;
}

it('does not deadlock with a password reset that ends the session meanwhile', async () => {
  await register('ada@example.com');
  const app = await signIn('ada@example.com');
  const device = await registerWhileLocked(
    app,
    // As a password reset does: the user row first, then the sessions.
    (tx) => tx.$queryRaw`SELECT id FROM users WHERE id = ${app.userId}::uuid FOR UPDATE`,
    (tx) => tx.session.update({ where: { id: app.sid }, data: { revokedAt: new Date() } }),
  );
  expect(device).toBeNull();
  expect(await devices()).toEqual([]);
});

it('does not register for a session that expires while it waits', async () => {
  await register('ada@example.com');
  const app = await signIn('ada@example.com');
  await stand.prisma.session.update({
    where: { id: app.sid },
    data: { expiresAt: new Date(Date.now() + 1_500) },
  });
  const device = await registerWhileLocked(
    app,
    // Only locked, not changed: Postgres does not check the row again after such a wait.
    (tx) => tx.$queryRaw`SELECT 1 FROM sessions WHERE id = ${app.sid}::uuid FOR UPDATE`,
    (tx) =>
      waitFor(async () => {
        const [row] = await tx.$queryRaw<{ expired: boolean }[]>`
          SELECT expires_at <= clock_timestamp() AS expired FROM sessions
          WHERE id = ${app.sid}::uuid`;
        expect(row?.expired).toBe(true);
      }),
  );
  expect(device).toBeNull();
  expect(await devices()).toEqual([]);
});

it('refuses a web session and a session of the other platform', async () => {
  await register('ada@example.com');
  const web = await fetch(await url('/auth/login'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'ada@example.com', password }),
  });
  expect(web.status).toBe(200);
  const { accessToken } = LoginResponseSchema.parse(await web.json());
  const fromBrowser = await fetch(await url('/me/push-devices'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ platform: 'android', token: 'fcm-token', appVersion: '1.0.0' }),
  });
  expect(fromBrowser.status).toBe(403);

  // An iOS session claiming to be Android.
  const ios = await signIn('ada@example.com');
  expect(
    (await registerDevice(ios, { platform: 'android', token: 'fcm-token', appVersion: '1.0.0' }))
      .status,
  ).toBe(403);
  expect(await devices()).toEqual([]);
});

it('removes only the caller’s own device and answers 404 for anything else', async () => {
  await register('ada@example.com');
  await register('bob@example.com');
  const ada = await signIn('ada@example.com');
  const bob = await signIn('bob@example.com');
  const adaDevice = PushDeviceSchema.parse(await (await registerDevice(ada)).json());

  const foreign = await removeDevice(bob, adaDevice.id);
  expect(foreign.status).toBe(404);
  expect(PushDeviceNotFoundResponseSchema.parse(await foreign.json()).code).toBe(
    'push_device.not_found',
  );
  expect(await devices()).toHaveLength(1);

  expect((await removeDevice(ada, adaDevice.id)).status).toBe(204);
  expect(await devices()).toEqual([]);
  expect((await removeDevice(ada, adaDevice.id)).status).toBe(404);
});

it('validates the body and requires a signed-in caller', async () => {
  await register('ada@example.com');
  const app = await signIn('ada@example.com');

  expect(
    (await registerDevice(app, { platform: 'web', token: APNS_TOKEN, appVersion: '1.0.0' })).status,
  ).toBe(400);
  expect(
    (await registerDevice(app, { platform: 'ios', token: 'a b', appVersion: '1.0.0' })).status,
  ).toBe(400);

  const anonymous = await fetch(await url('/me/push-devices'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...native },
    body: JSON.stringify({ platform: 'ios', token: APNS_TOKEN, appVersion: '1.0.0' }),
  });
  expect(anonymous.status).toBe(401);
  expect(await devices()).toEqual([]);
});

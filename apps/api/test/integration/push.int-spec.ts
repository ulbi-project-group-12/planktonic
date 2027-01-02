// Push sending (UL-497) on real Postgres: which devices a push goes to, and that a dead token is
// deleted without touching a row whose token changed since. The push services themselves are faked:
// there are no APNs or FCM keys in CI.
import { LoginResponseSchema, PushDeviceSchema } from '@app/contracts';
import { JwtService } from '@nestjs/jwt';
import { afterAll, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import type { PushProvider } from '../../src/modules/push/push-provider.js';
import { PushRepository } from '../../src/modules/push/push.repository.js';
import { PushSender } from '../../src/modules/push/push.sender.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS } from './support/wait.js';

const passwordBreach = vi
  .spyOn(PasswordBreachService.prototype, 'isBlocked')
  .mockResolvedValue(false);
afterAll(() => {
  passwordBreach.mockRestore();
});

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const jwt = new JwtService();
const password = 'example-passphrase';
/** A device can only be registered from a native session of its own platform. */
const native = (platform: 'ios' | 'android') => ({
  'x-client': platform,
  'x-app-version': '1.0.0',
});
const payload = { title: 'Ada', body: 'hi', threadId: 'c', data: {} };

async function url(path: string): Promise<string> {
  return `${await stand.apps[0]!.getUrl()}/api${path}`;
}

async function registerUser(email: string): Promise<void> {
  const response = await fetch(await url('/auth/register'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ada', email, password, confirmPassword: password }),
  });
  expect(response.status).toBe(201);
  await stand.prisma.user.updateMany({ where: { email }, data: { emailVerifiedAt: new Date() } });
}

/** Signs in as a native app and registers `token`: the user id, session id and device id. */
async function phone(email: string, platform: 'ios' | 'android', token: string) {
  const login = await fetch(await url('/auth/login'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...native(platform) },
    body: JSON.stringify({ email, password }),
  });
  expect(login.status).toBe(200);
  const { accessToken } = LoginResponseSchema.parse(await login.json());
  const { sid, sub } = jwt.decode<{ sid: string; sub: string }>(accessToken);
  const registered = await fetch(await url('/me/push-devices'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${accessToken}`,
      ...native(platform),
    },
    body: JSON.stringify({ platform, token, appVersion: '1.0.0' }),
  });
  expect(registered.status).toBe(200);
  const { id } = PushDeviceSchema.parse(await registered.json());
  return { userId: sub, sid, deviceId: id };
}

function fakeProvider(platform: 'IOS' | 'ANDROID', dead: string[] = []): PushProvider {
  return {
    platform,
    send: vi.fn((token: string) => Promise.resolve(dead.includes(token) ? 'dead' : 'sent')),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as PushProvider;
}

function repository(): PushRepository {
  return new PushRepository(stand.prisma as unknown as PrismaService);
}

it('sends to live sessions only: an expired session’s device is skipped', async () => {
  await registerUser('ada@example.com');
  const live = await phone('ada@example.com', 'ios', 'a'.repeat(64));
  const stale = await phone('ada@example.com', 'android', 'fcm-stale');
  await stand.prisma.session.update({
    where: { id: stale.sid },
    data: { expiresAt: new Date(Date.now() - 1000) },
  });
  const ios = fakeProvider('IOS');
  const android = fakeProvider('ANDROID');
  const sender = new PushSender(repository(), { IOS: ios, ANDROID: android });

  await expect(sender.sendToUsers([live.userId], payload)).resolves.toEqual({
    sent: 1,
    failed: 0,
    removed: 0,
    reached: [live.userId],
  });
  expect(ios.send).toHaveBeenCalledExactlyOnceWith('a'.repeat(64), payload);
  expect(android.send).not.toHaveBeenCalled();
});

it('deletes a token the push service called dead and keeps the others', async () => {
  await registerUser('ada@example.com');
  await registerUser('bob@example.com');
  const ada = await phone('ada@example.com', 'android', 'fcm-dead');
  const bob = await phone('bob@example.com', 'android', 'fcm-live');
  const sender = new PushSender(repository(), { ANDROID: fakeProvider('ANDROID', ['fcm-dead']) });

  await expect(sender.sendToUsers([ada.userId, bob.userId], payload)).resolves.toEqual({
    sent: 1,
    failed: 0,
    removed: 1,
    reached: [bob.userId],
  });
  const rows = await stand.prisma.pushDevice.findMany();
  expect(rows.map((row) => row.token)).toEqual(['fcm-live']);
});

it('leaves a row alone when its token changed after the send', async () => {
  await registerUser('ada@example.com');
  const ada = await phone('ada@example.com', 'android', 'fcm-old');
  await stand.prisma.pushDevice.update({
    where: { id: ada.deviceId },
    data: { token: 'fcm-new' },
  });

  await expect(repository().deleteDead([{ id: ada.deviceId, token: 'fcm-old' }])).resolves.toBe(0);
  expect(await stand.prisma.pushDevice.count()).toBe(1);
});

it('does not wait for a device that a revoke is deleting, so the two cannot deadlock', async () => {
  await registerUser('ada@example.com');
  const held = await phone('ada@example.com', 'android', 'fcm-held');
  const free = await phone('ada@example.com', 'ios', 'b'.repeat(64));
  const dead = [
    { id: held.deviceId, token: 'fcm-held' },
    { id: free.deviceId, token: 'b'.repeat(64) },
  ];

  await stand.prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM push_devices WHERE id = ${held.deviceId}::uuid FOR UPDATE`;
      // Returns while the other transaction still holds its row.
      expect(await repository().deleteDead(dead)).toBe(1);
    },
    { timeout: LOCK_HOLD_TIMEOUT_MS },
  );
  expect((await stand.prisma.pushDevice.findMany()).map(({ id }) => id)).toEqual([held.deviceId]);
  expect(await repository().deleteDead(dead)).toBe(1);
  expect(await stand.prisma.pushDevice.count()).toBe(0);
});

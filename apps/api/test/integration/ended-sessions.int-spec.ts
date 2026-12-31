// An ended session gets no web push and no personal socket events (UL-810), on real Postgres and
// Redis with two api replicas. Web push: POST /push/test sends to every browser a notification
// would go to, and the call to the push service is replaced, so `pushedTo` is who was really sent
// to. Sockets: the disconnect signal is lost, and the replica's own check finds the socket.
import {
  LoginResponseSchema,
  READ_UPDATED_EVENT,
  ReadUpdatedEvent,
  TwoFactorSetupStartResponseSchema,
  VoiceTokenResponseSchema,
} from '@app/contracts';
import { JwtService } from '@nestjs/jwt';
import { hash } from 'argon2';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import webPush from 'web-push';
import { AccessService } from '../../src/core/access/access.service.js';
import { LogMailTransport } from '../../src/core/mail/log.transport.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { totpAt } from '../../src/modules/auth/two-factor/totp.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { PushConfigService } from '../../src/modules/push/push-config.service.js';
import { PushSender } from '../../src/modules/push/push-sender.js';
import { PushSubscriptionsRepository } from '../../src/modules/push/push-subscriptions.repository.js';
import { RealtimeGateway } from '../../src/modules/realtime/realtime.gateway.js';
import { RealtimeService } from '../../src/modules/realtime/realtime.service.js';
import { recordEvents } from './support/events.js';
import { accessToken, authorization, createChannel } from './support/http.js';
import { createMailbox } from './support/mail.js';
import { keptByRecheck } from './support/recheck.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const jwt = new JwtService();
const PASSWORD = 'initial-horse-staple-42';
const NEW_PASSWORD = 'replaced-zebra-anchor-97';
const MINUTE = 60_000;

const keys = webPush.generateVAPIDKeys();
const mailbox = createMailbox();
let pushedTo: string[] = [];
const spies = [
  vi.spyOn(PasswordBreachService.prototype, 'isBlocked').mockResolvedValue(false),
  vi.spyOn(LogMailTransport.prototype, 'send').mockImplementation(mailbox.capture),
  vi
    .spyOn(PushConfigService.prototype, 'vapid')
    .mockReturnValue({ subject: 'mailto:ops@example.com', ...keys }),
  vi.spyOn(PushSender.prototype, 'deliver').mockImplementation(({ endpoint }) => {
    pushedTo.push(endpoint);
    return Promise.resolve('sent');
  }),
  // The scenarios run the check themselves; the real timer could disconnect a socket in the middle.
  vi.spyOn(RealtimeService.prototype, 'startSessionCheck').mockReturnValue(undefined),
];
afterAll(() => {
  for (const spy of spies) spy.mockRestore();
});
beforeEach(() => {
  mailbox.reset();
});

interface Browser {
  endpoint: string;
}
interface SignedIn {
  userId: string;
  sid: string;
  token: string;
  cookie: string;
}

const browser = (): Browser => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`,
});

async function call(path: string, method: string, headers: Record<string, string>, body?: unknown) {
  return fetch(`${await stand.apps[0]!.getUrl()}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const bearer = ({ token }: SignedIn) => ({ authorization: `Bearer ${token}` });

async function createUser(name: string): Promise<string> {
  const email = `${name}@example.com`;
  await stand.prisma.user.create({
    data: { name, email, passwordHash: await hash(PASSWORD), emailVerifiedAt: new Date() },
  });
  return email;
}

async function signIn(email: string, password = PASSWORD): Promise<SignedIn> {
  const response = await call('/auth/login', 'POST', {}, { email, password });
  expect(response.status).toBe(200);
  const { accessToken: token } = LoginResponseSchema.parse(await response.json());
  const { sid, sub } = jwt.decode<{ sid: string; sub: string }>(token);
  const cookie = /refresh_token=[^;]*/.exec(response.headers.get('set-cookie') ?? '')?.[0];
  return { userId: sub, sid, token, cookie: cookie! };
}

/** What the web client does whenever a session starts and on every load (push-binding.ts). */
async function bind(session: SignedIn, { endpoint }: Browser): Promise<void> {
  const response = await call('/push/subscriptions', 'PUT', bearer(session), {
    endpoint,
    keys: {
      p256dh:
        'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
      auth: 'tBHItJI5svbpez7KI4CCXg',
    },
  });
  expect(response.status).toBe(204);
}

/** The endpoints a push to this session's user goes to. */
async function push(session: SignedIn): Promise<string[]> {
  pushedTo = [];
  expect((await call('/push/test', 'POST', bearer(session))).status).toBe(200);
  return pushedTo.sort();
}

async function resetPassword(email: string): Promise<void> {
  const next = mailbox.nextMail();
  expect((await call('/auth/password-reset/request', 'POST', {}, { email })).status).toBe(202);
  const token = /\/reset-password#([A-Za-z0-9_-]{43})/.exec((await next).text)![1];
  const body = { token, password: NEW_PASSWORD, confirmPassword: NEW_PASSWORD };
  const confirmed = await call('/auth/password-reset/confirm', 'POST', {}, body);
  expect(confirmed.status).toBeLessThan(300);
}

/** A refresh token presented again after its rotation. */
async function reuseRefreshToken({ cookie }: SignedIn): Promise<Response> {
  expect((await call('/auth/refresh', 'POST', { cookie })).status).toBe(200);
  return call('/auth/refresh', 'POST', { cookie });
}

async function enableTwoFactor(session: SignedIn): Promise<Response> {
  const headers = bearer(session);
  expect((await call('/auth/reauth', 'POST', headers, { password: PASSWORD })).status).toBe(200);
  const setup = await call('/auth/two-factor/setup', 'POST', headers, {});
  const { secret } = TwoFactorSetupStartResponseSchema.parse(await setup.json());
  const code = totpAt(secret, Math.floor(Date.now() / 30_000));
  return call('/auth/two-factor/confirm', 'POST', headers, { code });
}

/** Waits until a query queues on a lock that the backend `pid` holds. */
const waitForBlockedBy = (pid: number) =>
  waitFor(async () => {
    const blocked = await stand.prisma.$queryRaw<unknown[]>`
      SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    expect(blocked).toHaveLength(1);
  });

const repository = () => new PushSubscriptionsRepository(stand.prisma as unknown as PrismaService);

describe('web push of an ended session', () => {
  it.each([
    ['logout', 200, (ended: SignedIn) => call('/auth/logout', 'POST', { cookie: ended.cookie })],
    [
      'a revoke from the session list',
      200,
      (ended: SignedIn, other: SignedIn) =>
        call(`/auth/sessions/${ended.sid}`, 'DELETE', bearer(other)),
    ],
    ['the reuse of a refresh token', 401, reuseRefreshToken],
    [
      'two-factor is turned on in the other browser',
      200,
      (_ended: SignedIn, other: SignedIn) => enableTwoFactor(other),
    ],
  ])('stops after %s; the other browser keeps its push', async (_name, status, end) => {
    const email = await createUser('ada');
    const [laptop, desktop] = [browser(), browser()];
    const [onLaptop, onDesktop] = [await signIn(email), await signIn(email)];
    await bind(onLaptop, laptop);
    await bind(onDesktop, desktop);
    expect(await push(onDesktop)).toEqual([laptop.endpoint, desktop.endpoint].sort());

    expect((await end(onLaptop, onDesktop)).status).toBe(status);

    expect(await push(onDesktop)).toEqual([desktop.endpoint]);
    // The trigger removed the row, so nothing is left to clean up.
    expect(await stand.prisma.pushSubscription.count()).toBe(1);
  });

  it('stops everywhere after a password reset, and starts again where the user signs in', async () => {
    const email = await createUser('ada');
    const [laptop, desktop] = [browser(), browser()];
    await bind(await signIn(email), laptop);
    await bind(await signIn(email), desktop);

    await resetPassword(email);
    const back = await signIn(email, NEW_PASSWORD);
    expect(await push(back)).toEqual([]);

    // The browser kept its subscription; the web client sends it for the new session by itself.
    await bind(back, laptop);
    expect(await push(back)).toEqual([laptop.endpoint]);
  });

  it('stops when the session expires, and the row goes with the next save', async () => {
    const email = await createUser('ada');
    const [laptop, desktop] = [browser(), browser()];
    const [onLaptop, onDesktop] = [await signIn(email), await signIn(email)];
    await bind(onLaptop, laptop);
    await bind(onDesktop, desktop);
    await stand.prisma.session.update({
      where: { id: onLaptop.sid },
      data: { expiresAt: new Date(Date.now() - 1) },
    });

    expect(await push(onDesktop)).toEqual([desktop.endpoint]);
    await bind(onDesktop, desktop);
    expect(await stand.prisma.pushSubscription.count()).toBe(1);
  });

  it('stops while the user is deactivated', async () => {
    const session = await signIn(await createUser('ada'));
    await bind(session, browser());
    expect(await repository().listForUser(session.userId)).toHaveLength(1);

    await stand.prisma.user.update({
      where: { id: session.userId },
      data: { deactivatedAt: new Date() },
    });
    expect(await repository().listForUser(session.userId)).toEqual([]);
  });

  it('never sends the former user’s push to a browser another user signed in on', async () => {
    const [ada, bea] = [await createUser('ada'), await createUser('bea')];
    const [shared, phone] = [browser(), browser()];
    const [adaShared, adaPhone] = [await signIn(ada), await signIn(ada)];
    await bind(adaShared, shared);
    await bind(adaPhone, phone);
    const beaShared = await signIn(bea);
    await bind(beaShared, shared);

    expect(await push(adaPhone)).toEqual([phone.endpoint]);
    expect(await push(beaShared)).toEqual([shared.endpoint]);

    // The end of Ada's old session there does not take Bea's push away.
    expect((await call('/auth/logout', 'POST', { cookie: adaShared.cookie })).status).toBe(200);
    expect(await push(beaShared)).toEqual([shared.endpoint]);

    // A row the previous release moved to Bea keeps Ada's session: it is sent for neither.
    await stand.prisma.pushSubscription.updateMany({
      where: { endpoint: shared.endpoint },
      data: { sessionId: adaPhone.sid },
    });
    expect(await push(beaShared)).toEqual([]);
    expect(await push(adaPhone)).toEqual([phone.endpoint]);
  });

  it('does not save a subscription for a session revoked while it waits, and does not deadlock', async () => {
    const session = await signIn(await createUser('ada'));
    const { saved } = await stand.prisma.$transaction(
      async (tx) => {
        // As a password reset does: the user row first, then the sessions.
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${session.userId}::uuid FOR UPDATE`;
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        const save = repository().upsert(
          session.userId,
          session.sid,
          { ...browser(), keys: { p256dh: 'p', auth: 'a' } },
          null,
        );
        save.catch(() => undefined);
        await waitForBlockedBy(holder!.pid);
        await tx.session.update({ where: { id: session.sid }, data: { revokedAt: new Date() } });
        // Wrapped: returning the promise itself would wait for it inside the transaction.
        return { saved: save };
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );
    expect(await saved).toBe(false);
    expect(await stand.prisma.pushSubscription.count()).toBe(0);
  });

  it('does not save a subscription for a session that expires while it waits', async () => {
    const session = await signIn(await createUser('ada'));
    await stand.prisma.session.update({
      where: { id: session.sid },
      data: { expiresAt: new Date(Date.now() + 1_500) },
    });
    const { saved } = await stand.prisma.$transaction(
      async (tx) => {
        // Only locked, not changed: Postgres does not check the row again after such a wait.
        await tx.$queryRaw`SELECT 1 FROM sessions WHERE id = ${session.sid}::uuid FOR UPDATE`;
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        const save = repository().upsert(
          session.userId,
          session.sid,
          { ...browser(), keys: { p256dh: 'p', auth: 'a' } },
          null,
        );
        save.catch(() => undefined);
        await waitForBlockedBy(holder!.pid);
        await waitFor(async () => {
          const [row] = await tx.$queryRaw<{ expired: boolean }[]>`
            SELECT expires_at <= clock_timestamp() AS expired FROM sessions
            WHERE id = ${session.sid}::uuid`;
          expect(row?.expired).toBe(true);
        });
        return { saved: save };
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );
    expect(await saved).toBe(false);
    expect(await stand.prisma.pushSubscription.count()).toBe(0);
  });
});

describe('the voice call of an ended session (UL-1098)', () => {
  /** Asks for a join token as the client does and returns the voice identity in it. */
  async function join(session: SignedIn, channelId: string): Promise<string> {
    const { workspace } = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: channelId },
      select: { workspace: { select: { slug: true } } },
    });
    const response = await call(
      `/workspaces/${workspace.slug}/channels/${channelId}/voice/token`,
      'POST',
      bearer(session),
    );
    expect(response.status).toBe(200);
    const { token } = VoiceTokenResponseSchema.parse(await response.json());
    return jwt.decode<{ sub: string }>(token).sub;
  }

  /** A channel that the user may read. */
  async function channelOf(email: string): Promise<string> {
    const { id: userId } = await stand.prisma.user.findFirstOrThrow({ where: { email } });
    const channelId = await createChannel(stand.prisma);
    const { workspaceId, projectId } = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: channelId },
    });
    await stand.prisma.workspaceMember.create({ data: { workspaceId, userId, role: 'MEMBER' } });
    await stand.prisma.projectMember.create({
      data: { projectId: projectId!, userId, role: 'MEMBER' },
    });
    return channelId;
  }

  /** The voice identities whose end is queued. */
  async function ending(): Promise<string[]> {
    const rows = await stand.prisma.voiceRevocation.findMany({ where: { completedAt: null } });
    const jobs = await stand.prisma.outbox.count({
      where: { id: { in: rows.map(({ jobId }) => jobId) }, type: 'voice.access_revoke_requested' },
    });
    expect(jobs).toBe(rows.length);
    return rows.map(({ userId, generation }) => `v2:${userId}:${String(generation)}`);
  }

  it.each([
    ['logout', 200, (ended: SignedIn) => call('/auth/logout', 'POST', { cookie: ended.cookie })],
    [
      'a revoke from the session list',
      200,
      (ended: SignedIn, other: SignedIn) =>
        call(`/auth/sessions/${ended.sid}`, 'DELETE', bearer(other)),
    ],
    [
      'a revoke of all the others',
      200,
      (_ended: SignedIn, other: SignedIn) => call('/auth/sessions', 'DELETE', bearer(other)),
    ],
    ['the reuse of a refresh token', 401, reuseRefreshToken],
    [
      'two-factor is turned on in the other browser',
      200,
      (_ended: SignedIn, other: SignedIn) => enableTwoFactor(other),
    ],
  ])('ends after %s; the call of the other session goes on', async (_name, status, end) => {
    const email = await createUser('ada');
    const [one, two] = [await channelOf(email), await channelOf(email)];
    const [laptop, desktop] = [await signIn(email), await signIn(email)];
    const gone = await join(laptop, one);
    await join(desktop, two);
    expect(await ending()).toEqual([]);

    expect((await end(laptop, desktop)).status).toBe(status);

    expect(await ending()).toEqual([gone]);
    expect(await stand.prisma.voiceRevocation.findFirst()).toMatchObject({ channelId: one });
  });

  it('ends in every session after a password reset, and a new sign-in may join again', async () => {
    const email = await createUser('ada');
    const [one, two] = [await channelOf(email), await channelOf(email)];
    const gone = [await join(await signIn(email), one), await join(await signIn(email), two)];
    // A call from before the session was stored ends too.
    await stand.prisma.voiceAccessState.updateMany({
      where: { channelId: two },
      data: { sessionId: null },
    });

    await resetPassword(email);

    expect((await ending()).sort()).toEqual(gone.sort());
    const back = await join(await signIn(email, NEW_PASSWORD), one);
    expect(await ending()).not.toContain(back);
  });
});

describe('a subscription saved before sessions were stored', () => {
  /** A row as the previous release writes it: no session, saved `ago` ms before now. */
  async function oldRow(userId: string, ago: number): Promise<string> {
    const { endpoint } = browser();
    await stand.prisma.pushSubscription.create({
      data: { userId, endpoint, p256dh: 'p', auth: 'a', updatedAt: new Date(Date.now() - ago) },
    });
    return endpoint;
  }
  async function session(userId: string, from: number, end: { revoked?: number; expires: number }) {
    await stand.prisma.session.create({
      data: {
        userId,
        refreshTokenHash: 'test',
        createdAt: new Date(Date.now() - from),
        expiresAt: new Date(Date.now() - end.expires),
        revokedAt: end.revoked === undefined ? null : new Date(Date.now() - end.revoked),
      },
    });
  }
  const LIVE = { expires: -60 * MINUTE };

  it('still gets push while every session it may belong to is live', async () => {
    const { id } = await stand.prisma.user.create({
      data: { name: 'ada', email: 'ada@example.com', passwordHash: '!' },
    });
    const endpoint = await oldRow(id, 30 * MINUTE);
    await session(id, 60 * MINUTE, LIVE);
    await session(id, 50 * MINUTE, LIVE);
    // Neither can have saved the row: one ended before it, the other began after it.
    await session(id, 60 * MINUTE, { ...LIVE, revoked: 40 * MINUTE });
    await session(id, 20 * MINUTE, { ...LIVE, revoked: 10 * MINUTE });

    expect(await repository().listForUser(id)).toEqual([expect.objectContaining({ endpoint })]);
  });

  it.each([
    ['revoked', { ...LIVE, revoked: 10 * MINUTE }],
    ['expired', { expires: 10 * MINUTE }],
  ])(
    'gets none once a session it may belong to has %s, until its browser binds it',
    async (_name, end) => {
      const signedIn = await signIn(await createUser('ada'));
      const endpoint = await oldRow(signedIn.userId, 30 * MINUTE);
      await session(signedIn.userId, 60 * MINUTE, end);

      expect(await push(signedIn)).toEqual([]);
      await bind(signedIn, { endpoint });
      expect(await push(signedIn)).toEqual([endpoint]);
    },
  );
});

describe('personal events of an ended session whose disconnect was lost', () => {
  it('Postgres cancels a check that takes too long, and the next one works', async () => {
    const { sid } = await signIn(await createUser('ada'));
    const access = stand.apps[1]!.get(AccessService);
    await stand.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE sessions IN ACCESS EXCLUSIVE MODE`;
        // While the lock is still held, so it is the timeout that ends the query.
        await expect(access.listLiveSessionIds([sid])).rejects.toThrow(/statement timeout/);
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );
    expect(await access.listLiveSessionIds([sid])).toEqual([sid]);
  });

  it.each(['revoked', 'expired'])(
    'stop at the next check of its replica when it is %s; other sockets stay',
    async (how) => {
      const [one, two] = stand.apps;
      const channelId = await createChannel(stand.prisma);
      await stand.prisma.channel.update({ where: { id: channelId }, data: { lastSeq: 60n } });
      const token = await accessToken(one!);
      const { sid } = jwt.decode<{ sid: string }>(token);
      const [tabA, tabB] = [
        await stand.connect(two!, 'ended, tab A', { token }),
        await stand.connect(two!, 'ended, tab B', { token }),
      ];
      const other = await stand.connect(two!, 'other session');
      for (const tab of [tabA, tabB]) await keptByRecheck(two!, tab);
      const events = [tabA, tabB, other].map((socket) =>
        recordEvents(socket, READ_UPDATED_EVENT, ReadUpdatedEvent.parse),
      );
      const markRead = async (seq: string) => {
        const response = await call(
          `/channels/${channelId}/read`,
          'POST',
          { authorization: await authorization(one!, DEFAULT_AUTHOR_ID) },
          { seq },
        );
        expect(response.status).toBe(200);
      };

      if (how === 'revoked') {
        // Instance 1 revokes through its API while it cannot publish: instance 2 hears nothing.
        const adapter = one!.get(RealtimeGateway).server.of('/').adapter as unknown as {
          doPublish: (message: unknown) => Promise<string>;
        };
        const failing = vi.spyOn(adapter, 'doPublish').mockRejectedValue(new Error('lost'));
        try {
          const headers = { authorization: await authorization(one!, DEFAULT_AUTHOR_ID) };
          expect((await call(`/auth/sessions/${sid}`, 'DELETE', headers)).status).toBe(200);
        } finally {
          failing.mockRestore();
        }
      } else {
        await stand.prisma.session.update({
          where: { id: sid },
          data: { expiresAt: new Date(Date.now() - 1) },
        });
      }
      // The gap this check bounds: the sockets are open and still hear of the user.
      await markRead('10');
      await Promise.all(events.map((recorded) => recorded.waitForCount(1)));

      // What the timer of instance 2 runs every SESSION_CHECK_MS (realtime.gateway.spec.ts).
      await two!.get(RealtimeService).disconnectEndedSessions();
      await waitFor(() => {
        expect([tabA.connected, tabB.connected, other.connected]).toEqual([false, false, true]);
      });

      await markRead('20');
      await events[2]!.waitForCount(2);
      expect(events.map((recorded) => recorded.events.length)).toEqual([1, 1, 2]);
    },
    caseTimeout(5),
  );
});

// A platform admin bans, unbans and signs out a user (UL-565) on real Postgres and Redis with two
// api replicas: everything the person has open ends, nothing lets them back in until the unban, and
// the unban gives back what they had. Run with `pnpm test:integration`.
import { createHash, randomUUID, randomUUIDv7 } from 'node:crypto';
import {
  AdminSignOutUserResponseSchema,
  AdminUserDetailsResponseSchema,
  LoginResponseSchema,
  MESSAGE_NEW_EVENT,
} from '@app/contracts';
import { JwtService } from '@nestjs/jwt';
import { argon2id, hash } from 'argon2';
import type { Job } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LogMailTransport } from '../../src/core/mail/log.transport.js';
import { MailService } from '../../src/core/mail/mail.service.js';
import { PresenceConnection } from '../../src/core/realtime/presence/presence.connection.js';
import {
  presenceEntriesKey,
  presenceStateKey,
} from '../../src/core/realtime/presence/presence.store.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { PlatformRole, type WsRole } from '../../src/generated/prisma/client.js';
import { AccountLetterProcessor } from '../../src/modules/admin/account-letter.processor.js';
import { AccountLetterRepository } from '../../src/modules/admin/account-letter.repository.js';
import { AccountLetterService } from '../../src/modules/admin/account-letter.service.js';
import { ScheduledMessageSender } from '../../src/modules/scheduled-messages/scheduled-message-sender.js';
import { barrier } from './support/barrier.js';
import { recordEvents, waitForDisconnect } from './support/events.js';
import { authorization, openAdminMode, postMessage } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { waitingOn } from './support/locks.js';
import { createMailbox } from './support/mail.js';
import { MANUAL_SWEEP_TIMINGS } from './support/presence.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const mailbox = createMailbox();
const send = vi.spyOn(LogMailTransport.prototype, 'send').mockImplementation(mailbox.capture);
afterAll(() => {
  send.mockRestore();
});

// The presence grace never ends by itself here: the one case about it spends it by hand.
const stand = useStand({
  instances: ['test-api-1', 'test-api-2'],
  presenceTimings: { ...MANUAL_SWEEP_TIMINGS, graceMs: 10 * 60 * 1000 },
});
const app = (index = 0) => stand.apps[index]!;
const jwt = new JwtService();

const PASSWORD = 'initial-horse-staple-42';
const REASON = 'Spam in public channels';
let passwordHash = '';
beforeAll(async () => {
  passwordHash = await hash(PASSWORD, { type: argon2id });
});
beforeEach(async () => {
  mailbox.reset();
  await Promise.all(stand.apps.map((each) => each.get(SettingsService).reload()));
});

interface Answer {
  status: number;
  text: string;
  body: Record<string, unknown> & { code?: string };
  headers: Headers;
}

async function call(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<Answer> {
  const response = await fetch(`${await app().getUrl()}/api${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    text,
    body: (text ? JSON.parse(text) : {}) as Answer['body'],
    headers: response.headers,
  };
}

const as = (header: string) => ({ authorization: header });

function createUser(name: string, extra: Record<string, unknown> = {}) {
  return stand.prisma.user.create({
    data: {
      name,
      email: `${name}-${randomUUID()}@users.invalid`,
      passwordHash,
      emailVerifiedAt: new Date(),
      ...extra,
    },
    select: { id: true, email: true },
  });
}

/** A platform admin in Admin Mode. */
async function admin() {
  const user = await createUser('support', {
    totpEnabledAt: new Date(),
    platformRole: PlatformRole.PLATFORM_ADMIN,
  });
  const header = await authorization(app(), user.id);
  const sessionId = await openAdminMode(stand.prisma, header);
  return { id: user.id, header, sessionId };
}

type Action = 'ban' | 'unban' | 'sign-out';

function act(header: string, action: Action, userId: string, reason = REASON) {
  return call('POST', `/admin/users/${userId}/${action}`, as(header), { reason });
}

async function done(answer: Promise<Answer>): Promise<Answer> {
  const response = await answer;
  expect(response.status, response.text).toBe(200);
  return response;
}

/** Two people in one project with its PUBLIC channel. */
async function team(role: WsRole = 'MEMBER') {
  const user = await createUser('ada');
  const peer = await createUser('bob');
  const slug = `ban-${randomUUID().slice(0, 8)}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [
          { userId: user.id, role },
          { userId: peer.id, role: 'MEMBER' },
        ],
      },
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          members: {
            create: [
              { userId: user.id, role: 'MEMBER' },
              { userId: peer.id, role: 'MEMBER' },
            ],
          },
        },
      },
    },
    select: { id: true, projects: { select: { id: true } } },
  });
  const projectId = workspace.projects[0]!.id;
  const { id: channelId } = await stand.prisma.channel.create({
    data: {
      type: 'PUBLIC',
      name: 'general',
      createdById: peer.id,
      workspaceId: workspace.id,
      projectId,
    },
    select: { id: true },
  });
  return { user, peer, slug, workspaceId: workspace.id, projectId, channelId };
}

const login = (email: string, password = PASSWORD) =>
  call('POST', '/auth/login', {}, { email, password });

/** A real sign-in: the access token, its session and the refresh cookie a browser keeps. */
async function signIn(email: string) {
  const answer = await done(login(email));
  const { accessToken } = LoginResponseSchema.parse(answer.body);
  const { sid } = jwt.decode<{ sid: string }>(accessToken);
  const cookie = /(?:^|[;,] *)refresh_token=([^;]*)/.exec(answer.headers.get('set-cookie') ?? '');
  if (!cookie?.[1]) throw new Error('Expected a refresh_token cookie');
  return { accessToken, sid, cookie: `refresh_token=${cookie[1]}` };
}

/** The journal records of the admin's actions on this user, oldest first. */
function journal(userId: string) {
  return stand.prisma.auditLog.findMany({
    where: { subjectUserId: userId, action: { startsWith: 'admin.user.' }, targetType: 'user' },
    orderBy: { createdAt: 'asc' },
  });
}

/** The records of changes: opening the card is journaled as well. */
async function changes(userId: string) {
  const actions = ['admin.user.ban', 'admin.user.unban', 'admin.user.sign_out'];
  return (await journal(userId)).filter(({ action }) => actions.includes(action));
}

describe('a ban ends what is open', () => {
  it(
    'stops the events of a socket open on either replica and refuses every session',
    async () => {
      const { user, peer, channelId } = await team();
      const support = await admin();
      const [first, second] = [await signIn(user.email), await signIn(user.email)];
      const sockets = [
        await stand.connect(app(0), 'ada-1', { token: first.accessToken }),
        await stand.connect(app(1), 'ada-2', { token: second.accessToken }),
      ];
      const watcher = await stand.connect(app(1), 'bob', { as: peer.id });
      const seen = sockets.map((socket) => recordEvents(socket, MESSAGE_NEW_EVENT));
      const seenByPeer = recordEvents(watcher, MESSAGE_NEW_EVENT);

      expect((await postMessage(app(), channelId, 'before', undefined, peer.id)).status).toBe(201);
      await Promise.all(seen.map((events) => events.waitForCount(1)));

      const closed = sockets.map((socket) => waitForDisconnect(socket));
      const answer = await done(act(support.header, 'ban', user.id));
      expect(AdminUserDetailsResponseSchema.parse(answer.body)).toMatchObject({
        deactivatedAt: expect.any(String) as string,
        deactivationReason: REASON,
        sessions: [],
      });
      await Promise.all(closed);

      expect((await postMessage(app(), channelId, 'after', undefined, peer.id)).status).toBe(201);
      await seenByPeer.waitForCount(2);
      await barrier(stand.apps, [watcher]);
      for (const events of seen) expect(events.events).toHaveLength(1);

      for (const [index, device] of [first, second].entries()) {
        expect((await call('GET', '/auth/me', as(`Bearer ${device.accessToken}`))).status).toBe(
          401,
        );
        expect((await call('POST', '/auth/refresh', { cookie: device.cookie })).status).toBe(401);
        await stand.refused(app(index), `ada-again-${String(index)}`, {
          token: device.accessToken,
        });
      }
      const live = await stand.prisma.session.count({
        where: { userId: user.id, revokedAt: null },
      });
      expect(live).toBe(0);
      // The same disconnects wait in the outbox, for an api that stops right after the commit.
      const [event] = await stand.prisma.outbox.findMany({
        where: { type: 'user.sessions_revoked' },
      });
      const { sessionIds } = event!.payload as { sessionIds: string[] };
      expect([...sessionIds].sort()).toEqual([first.sid, second.sid].sort());
    },
    caseTimeout(3),
  );

  it('leaves nobody online', async () => {
    const { user, peer, slug } = await team();
    const support = await admin();
    const socket = await stand.connect(app(1), 'ada', { as: user.id });
    const online = async () => {
      const header = await authorization(app(), peer.id);
      const answer = await done(call('GET', `/workspaces/${slug}/presence`, as(header)));
      return answer.body.onlineUserIds;
    };
    await waitFor(async () => {
      expect(await online()).toContain(user.id);
    });

    const closed = waitForDisconnect(socket);
    await done(act(support.header, 'ban', user.id));
    await closed;
    // The grace of a lost connection starts; spend it instead of waiting it out.
    await waitFor(async () => {
      expect(await stand.redis.zCard(presenceEntriesKey(user.id))).toBe(0);
      expect(await stand.redis.hGet(presenceStateKey(user.id), 'offlineAt')).toEqual(
        expect.any(String),
      );
    });
    await stand.redis.hSet(presenceStateKey(user.id), 'offlineAt', 1);
    await app()
      .get(PresenceConnection)
      .run((store) => store.settle(user.id));

    expect(await online()).not.toContain(user.id);
  }, 40_000);

  it('drops both kinds of push address', async () => {
    const { user } = await team();
    const support = await admin();
    const { sid } = await signIn(user.email);
    await stand.prisma.pushDevice.create({
      data: {
        userId: user.id,
        sessionId: sid,
        platform: 'IOS',
        token: randomUUID(),
        appVersion: '1.0.0',
      },
    });
    await stand.prisma.pushSubscription.create({
      data: {
        userId: user.id,
        sessionId: sid,
        endpoint: `https://push.example/${randomUUID()}`,
        p256dh: 'p256dh',
        auth: 'auth',
      },
    });

    await done(act(support.header, 'ban', user.id));

    expect(await stand.prisma.pushDevice.count({ where: { userId: user.id } })).toBe(0);
    expect(await stand.prisma.pushSubscription.count({ where: { userId: user.id } })).toBe(0);
  });

  it('cancels unfinished AI requests and queues the end of calls', async () => {
    const { user, slug, channelId } = await team();
    const support = await admin();
    const header = await authorization(app(), user.id);
    const request = await call('POST', '/ai/requests', as(header), {
      kind: 'CATCHUP',
      scope: { type: 'CHANNEL', workspaceSlug: slug, channelId },
      clientRequestId: randomUUID(),
    });
    expect(request.status, request.text).toBe(201);
    // Signing a voice token writes this row.
    await stand.prisma.voiceAccessState.create({ data: { channelId, userId: user.id } });

    await done(act(support.header, 'ban', user.id));

    expect(await stand.prisma.aiRequest.findMany({ where: { userId: user.id } })).toMatchObject([
      { status: 'CANCELLED' },
    ]);
    const revocations = () => stand.prisma.voiceRevocation.findMany({ where: { userId: user.id } });
    expect(await revocations()).toMatchObject([{ channelId, generation: 1n, completedAt: null }]);

    // A call after the unban is of the next generation, which the queued one does not end.
    await done(act(support.header, 'unban', user.id));
    expect(await revocations()).toHaveLength(1);
    expect(
      await stand.prisma.voiceAccessState.findMany({ where: { userId: user.id } }),
    ).toMatchObject([{ generation: 2n }]);
  });

  it('ends a support sign-in into the account', async () => {
    const { user } = await team();
    const support = await admin();
    const signedIn = await impersonate(stand, user.id);
    expect((await call('GET', '/workspaces', as(signedIn))).status).toBe(200);

    await done(act(support.header, 'ban', user.id));

    expect((await call('GET', '/workspaces', as(signedIn))).status).toBe(401);
    expect(
      await stand.prisma.impersonation.findMany({ where: { targetUserId: user.id } }),
    ).toMatchObject([{ endReason: 'STOPPED', endedAt: expect.any(Date) as Date }]);
  });

  it('fails a scheduled message at its time instead of sending it', async () => {
    const { user, channelId } = await team();
    const support = await admin();
    const row = await stand.prisma.scheduledMessage.create({
      data: {
        channelId,
        authorId: user.id,
        clientMsgId: randomUUIDv7(),
        body: 'good morning',
        sendAt: new Date(),
        // Claimed by the job, as the worker does before it sends.
        status: 'SENDING',
      },
    });

    await done(act(support.header, 'ban', user.id));
    const outcome = await app().get(ScheduledMessageSender).send(row, { enforceLateness: true });

    expect(outcome).toMatchObject({ outcome: 'failed' });
    expect(await stand.prisma.message.count({ where: { channelId } })).toBe(0);
    const { status } = await stand.prisma.scheduledMessage.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(status).toBe('FAILED');
  });
});

describe('a banned person', () => {
  it('is told so only after the right password; a reset and a sign-in link stay neutral', async () => {
    const { user } = await team();
    const support = await admin();
    await done(act(support.header, 'ban', user.id));
    for (const row of await letterRows(user.id)) await sendLetter(row);

    expect(await login(user.email)).toMatchObject({
      status: 403,
      body: { code: 'auth.account_blocked' },
    });
    const wrong = await login(user.email, 'wrong-horse-staple-42');
    const unknown = await login(`nobody-${randomUUID()}@users.invalid`);
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe(unknown.body.code);

    for (const path of ['/auth/password-reset/request', '/auth/email-link']) {
      const banned = await call('POST', path, {}, { email: user.email });
      const nobody = await call('POST', path, {}, { email: `n-${randomUUID()}@users.invalid` });
      expect(banned.status, banned.text).toBe(202);
      expect({ status: banned.status, keys: Object.keys(banned.body).sort() }).toEqual({
        status: nobody.status,
        keys: Object.keys(nobody.body).sort(),
      });
    }
    // Only the letter about the ban went to the address, and nothing can be spent later.
    expect(mailbox.letters.filter(({ to }) => to === user.email)).toHaveLength(1);
    const where = { userId: user.id };
    expect(await stand.prisma.passwordResetToken.count({ where })).toBe(0);
    expect(await stand.prisma.signInLink.count({ where })).toBe(0);
  });

  it('passes no access check, whatever their session says', async () => {
    const { user, slug, channelId } = await team();
    const support = await admin();
    await done(act(support.header, 'ban', user.id));
    // A session the ban did not see: the account itself is what is refused.
    const header = as(await authorization(app(), user.id));

    const answers = [
      await call('GET', '/auth/me', header),
      await call('GET', '/workspaces', header),
      await call('GET', `/workspaces/${slug}`, header),
      await call('GET', `/workspaces/${slug}/projects/WEB/tasks`, header),
      await call('GET', `/channels/${channelId}/messages`, header),
      await call('POST', `/channels/${channelId}/messages`, header, {
        clientMsgId: randomUUIDv7(),
        body: 'hello',
      }),
    ];

    for (const { status } of answers) expect([401, 403, 404]).toContain(status);
    expect(await stand.prisma.message.count({ where: { channelId } })).toBe(0);
  });

  it('loses a workspace change that waits behind the ban', async () => {
    const { user, peer, slug, workspaceId } = await team('OWNER');
    const header = as(await authorization(app(), user.id));
    let change: Promise<Answer> | undefined;
    try {
      await stand.prisma.$transaction(
        async (tx) => {
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid FROM users WHERE id = ${user.id}::uuid
            FOR NO KEY UPDATE`;
          change = call('PATCH', `/workspaces/${slug}/members/${peer.id}/role`, header, {
            role: 'ADMIN',
          });
          await waitFor(async () => {
            expect(await waitingOn(stand.prisma, holder!.pid)).not.toBeNull();
          });
          await tx.user.update({ where: { id: user.id }, data: { deactivatedAt: new Date() } });
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );
      expect([401, 403, 404]).toContain((await change!).status);
    } finally {
      await change?.catch(() => undefined);
    }
    const { role } = await stand.prisma.workspaceMember.findUniqueOrThrow({
      where: { workspaceId_userId: { workspaceId, userId: peer.id } },
    });
    expect(role).toBe('MEMBER');
  });
});

describe('an unban', () => {
  it('gives back the sign-in and the roles', async () => {
    const { user, slug, workspaceId } = await team('OWNER');
    const support = await admin();
    await done(act(support.header, 'ban', user.id));
    expect(await stand.prisma.workspaceMember.count({ where: { workspaceId } })).toBe(2);

    const answer = await done(act(support.header, 'unban', user.id, 'Appeal accepted'));
    expect(answer.body).toMatchObject({ deactivatedAt: null, deactivationReason: null });

    const { accessToken } = await signIn(user.email);
    const workspace = await done(call('GET', `/workspaces/${slug}`, as(`Bearer ${accessToken}`)));
    expect(workspace.body).toMatchObject({ role: 'OWNER' });
  });

  it('does not revive a sign-in, a reset or a two-factor recovery started before', async () => {
    const { user } = await team();
    const support = await admin();
    const data = { userId: user.id, expiresAt: new Date(Date.now() + 60 * 60 * 1000) };
    await stand.prisma.passwordResetToken.create({ data: { ...data, tokenHash: randomUUID() } });
    await stand.prisma.signInLink.create({
      data: { ...data, tokenHash: randomUUID(), codeHash: randomUUID() },
    });
    await stand.prisma.twoFactorLoginChallenge.create({
      data: { ...data, tokenHash: randomUUID(), passwordHash },
    });
    const { id: recoveryId } = await stand.prisma.twoFactorRecovery.create({
      data: {
        userId: user.id,
        cancelTokenHash: createHash('sha256').update(user.id).digest('hex'),
        totpGeneration: 1,
        status: 'PENDING',
        activatedAt: new Date(),
        executeAt: data.expiresAt,
      },
    });

    await done(act(support.header, 'ban', user.id));
    await done(act(support.header, 'unban', user.id));

    const where = { userId: user.id };
    expect(await stand.prisma.passwordResetToken.count({ where })).toBe(0);
    expect(await stand.prisma.signInLink.count({ where })).toBe(0);
    expect(await stand.prisma.twoFactorLoginChallenge.count({ where })).toBe(0);
    expect(
      await stand.prisma.twoFactorRecovery.findUniqueOrThrow({ where: { id: recoveryId } }),
    ).toMatchObject({ status: 'CANCELLED' });
    expect(await stand.prisma.auditLog.findMany({ where: { targetId: recoveryId } })).toMatchObject(
      [
        {
          action: 'two_factor.recovery_cancelled',
          actorUserId: support.id,
          reason: 'account_banned',
        },
      ],
    );
  });
});

/** The letters waiting in the outbox for this user, oldest first. */
async function letterRows(userId: string) {
  const rows = await stand.prisma.outbox.findMany({
    where: { type: 'user.account_letter' },
    orderBy: { createdAt: 'asc' },
  });
  return rows.filter(({ payload }) => (payload as { userId: string }).userId === userId);
}

/** Runs the job of an outbox row, as the worker does. */
function sendLetter({ payload }: { payload: unknown }): Promise<void> {
  const letters = new AccountLetterService(
    new AccountLetterRepository(stand.prisma as unknown as PrismaService),
    app().get(MailService, { strict: false }),
    app().get(SettingsService),
  );
  return new AccountLetterProcessor(letters).process({ data: payload } as Job);
}

describe('the journal and the letters', () => {
  it('records each change once with its reason, and writes to the user in letters only', async () => {
    const { user } = await team();
    const support = await admin();
    await signIn(user.email);

    await done(act(support.header, 'ban', user.id));
    await done(act(support.header, 'ban', user.id, 'Another reason'));
    const [banLetter, ...repeated] = await letterRows(user.id);
    expect(repeated).toEqual([]);
    await sendLetter(banLetter!);
    await done(act(support.header, 'unban', user.id, 'Appeal accepted'));
    await done(act(support.header, 'unban', user.id, 'Again'));
    const [, unbanLetter, ...more] = await letterRows(user.id);
    expect(more).toEqual([]);
    await sendLetter(unbanLetter!);
    // A copy of the first job that comes late: the account is open again.
    await sendLetter(banLetter!);

    const records = await changes(user.id);
    const actor = { actorKind: 'USER', actorUserId: support.id, targetId: user.id };
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      ...actor,
      action: 'admin.user.ban',
      reason: REASON,
      before: { deactivatedAt: null },
      after: { deactivatedAt: expect.any(String) as string },
      meta: { revokedSessionCount: 1 },
    });
    expect(records[1]).toMatchObject({
      ...actor,
      action: 'admin.user.unban',
      reason: 'Appeal accepted',
      after: { deactivatedAt: null },
    });
    const text = JSON.stringify(records, (_key, value: unknown) =>
      typeof value === 'bigint' ? String(value) : value,
    );
    expect(text).not.toContain(user.email);

    expect([banLetter!.payload, unbanLetter!.payload]).toEqual(
      records.map(({ id }) => ({ userId: user.id, auditId: id })),
    );
    const letters = mailbox.letters.filter(({ to }) => to === user.email);
    expect(letters.map(({ idempotencyKey }) => idempotencyKey)).toEqual([
      `account-blocked/${records[0]!.id}`,
      `account-unblocked/${records[1]!.id}`,
    ]);
    expect(letters[0]!.text).toContain(REASON);
    expect(letters[1]!.text).not.toContain('Appeal accepted');
  });
});

describe('a sign-out everywhere', () => {
  it('ends the sessions and calls and leaves the account open', async () => {
    const { user, channelId } = await team();
    // Signing a voice token writes this row.
    await stand.prisma.voiceAccessState.create({ data: { channelId, userId: user.id } });
    const support = await admin();
    const device = await signIn(user.email);
    const socket = await stand.connect(app(1), 'ada', { token: device.accessToken });
    const closed = waitForDisconnect(socket);

    const answer = await done(act(support.header, 'sign-out', user.id));

    expect(AdminSignOutUserResponseSchema.parse(answer.body)).toEqual({ revokedCount: 1 });
    await closed;
    expect((await call('POST', '/auth/refresh', { cookie: device.cookie })).status).toBe(401);
    const where = { userId: user.id };
    expect(await stand.prisma.voiceRevocation.findMany({ where })).toMatchObject([
      { channelId, generation: 1n, forced: true },
    ]);
    expect(await stand.prisma.voiceAccessState.findMany({ where })).toMatchObject([
      { generation: 2n },
    ]);
    await signIn(user.email);
    expect(await changes(user.id)).toMatchObject([
      { action: 'admin.user.sign_out', reason: REASON, meta: { revokedSessionCount: 1 } },
    ]);
    expect(mailbox.letters).toHaveLength(0);
    expect(await letterRows(user.id)).toEqual([]);
  });
});

describe('who may act, and on whom', () => {
  it.each<Action>(['ban', 'unban', 'sign-out'])(
    '%s: a platform admin in Admin Mode, on anyone but a platform admin',
    async (action) => {
      const { user, peer } = await team('OWNER');
      const support = await admin();
      const other = await admin();
      const outsider = await authorization(app(), peer.id);
      const withoutMode = await authorization(app(), support.id);

      expect((await act(outsider, action, user.id)).status).toBe(404);
      expect((await act(withoutMode, action, user.id)).status).toBe(403);
      expect((await act(support.header, action, user.id, '  ')).status).toBe(400);
      expect(await act(support.header, action, randomUUIDv7())).toMatchObject({
        status: 404,
        body: { code: 'admin.user_not_found' },
      });
      for (const target of [other.id, support.id]) {
        expect(await act(support.header, action, target)).toMatchObject({
          status: 403,
          body: { code: 'admin.user_protected' },
        });
      }

      const touched = await stand.prisma.user.count({ where: { deactivatedAt: { not: null } } });
      expect(touched).toBe(0);
      expect(await changes(other.id)).toEqual([]);
      expect(await changes(user.id)).toEqual([]);
    },
  );

  it('refuses a ban that waited while the user became a platform admin', async () => {
    const { user } = await team();
    const support = await admin();
    let ban: Promise<Answer> | undefined;
    try {
      await stand.prisma.$transaction(
        async (tx) => {
          // What the grant on the server does: the user's row first, then the role.
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid FROM users WHERE id = ${user.id}::uuid FOR UPDATE`;
          ban = act(support.header, 'ban', user.id);
          await waitFor(async () => {
            expect(await waitingOn(stand.prisma, holder!.pid)).not.toBeNull();
          });
          await tx.user.update({
            where: { id: user.id },
            data: { platformRole: PlatformRole.PLATFORM_ADMIN, totpEnabledAt: new Date() },
          });
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );
      expect(await ban!).toMatchObject({ status: 403, body: { code: 'admin.user_protected' } });
    } finally {
      await ban?.catch(() => undefined);
    }
    const { deactivatedAt } = await stand.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(deactivatedAt).toBeNull();
  });

  it.each([
    { action: 'ban', loss: 'role', status: 404 },
    { action: 'ban', loss: 'second factor', status: 403, code: 'platform.two_factor_required' },
    { action: 'ban', loss: 'Admin Mode', status: 403, code: 'platform.admin_mode_required' },
    { action: 'ban', loss: 'session', status: 401 },
    { action: 'unban', loss: 'role', status: 404 },
    { action: 'sign-out', loss: 'role', status: 404 },
  ] as const)(
    '$action: refused when the admin lost the $loss while the request waited',
    async ({ action, loss, status, ...rest }) => {
      const { user } = await team();
      const support = await admin();
      await signIn(user.email);
      const deactivatedAt = action === 'unban' ? new Date() : null;
      await stand.prisma.user.update({ where: { id: user.id }, data: { deactivatedAt } });
      const session = { where: { id: support.sessionId } };
      const account = { where: { id: support.id } };
      let request: Promise<Answer> | undefined;
      try {
        await stand.prisma.$transaction(
          async (tx) => {
            // The guard reads without a lock and lets the request in; its transaction waits here.
            const [holder] = await tx.$queryRaw<{ pid: number }[]>`
              SELECT pg_backend_pid() AS pid FROM users WHERE id = ${support.id}::uuid FOR UPDATE`;
            request = act(support.header, action, user.id);
            await waitFor(async () => {
              expect(await waitingOn(stand.prisma, holder!.pid)).not.toBeNull();
            });
            if (loss === 'role') await tx.user.update({ ...account, data: { platformRole: null } });
            if (loss === 'second factor') {
              await tx.user.update({ ...account, data: { totpEnabledAt: null } });
            }
            if (loss === 'Admin Mode') {
              await tx.session.update({ ...session, data: { adminModeUntil: null } });
            }
            if (loss === 'session') {
              await tx.session.update({ ...session, data: { revokedAt: new Date() } });
            }
          },
          { timeout: LOCK_HOLD_TIMEOUT_MS },
        );
        const answer = await request!;
        expect(answer.status, answer.text).toBe(status);
        if ('code' in rest) expect(answer.body.code).toBe(rest.code);
      } finally {
        await request?.catch(() => undefined);
      }
      expect(await stand.prisma.user.findUniqueOrThrow({ where: { id: user.id } })).toMatchObject({
        deactivatedAt,
      });
      const open = { userId: user.id, revokedAt: null };
      expect(await stand.prisma.session.count({ where: open })).toBe(1);
      expect(await changes(user.id)).toEqual([]);
      expect(await letterRows(user.id)).toEqual([]);
    },
  );

  it('puts the loss of the role after a ban that already waits for the user', async () => {
    const { user } = await team();
    const support = await admin();
    let ban: Promise<Answer> | undefined;
    let revoke: Promise<unknown> | undefined;
    try {
      await stand.prisma.$transaction(
        async (tx) => {
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid FROM users WHERE id = ${user.id}::uuid FOR UPDATE`;
          ban = act(support.header, 'ban', user.id);
          let banPid: number | null = null;
          await waitFor(async () => {
            banPid = await waitingOn(stand.prisma, holder!.pid);
            expect(banPid).not.toBeNull();
          });
          revoke = stand.prisma.user
            .update({ where: { id: support.id }, data: { platformRole: null } })
            .then(() => undefined);
          await waitFor(async () => {
            expect(await waitingOn(stand.prisma, banPid!)).not.toBeNull();
          });
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );
      await done(ban!);
      await revoke;
    } finally {
      await ban?.catch(() => undefined);
      await revoke?.catch(() => undefined);
    }
    // The next request is refused: the role is gone.
    expect((await act(support.header, 'unban', user.id)).status).toBe(404);
    expect(await changes(user.id)).toMatchObject([{ action: 'admin.user.ban' }]);
  });
});

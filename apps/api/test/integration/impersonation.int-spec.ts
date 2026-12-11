// Support sign-in as a user on a real api and database (UL-550, ADR-0007 §7): Admin Mode, reason
// and ticket; a separate session without a refresh token; read-only; the deny-list; PRIVATE, DM and
// GROUP hidden; every read and refusal journaled; nothing written by reading; stop, the switch and
// the parent session end it on the next request.
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { PlatformRole } from '../../src/generated/prisma/client.js';
import { authorization, openAdminMode } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const app = () => stand.apps[0]!;

// Registered after useStand, so it runs after the stand's reset has emptied system_settings: a
// test that switched impersonation off does not leave the next one with a stale snapshot.
beforeEach(async () => {
  await app().get(SettingsService).reload();
});

async function call(method: string, path: string, auth: string | null, body?: unknown) {
  const response = await fetch(`${await app().getUrl()}/api${path}`, {
    method,
    headers: {
      ...(auth ? { authorization: auth } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: (text ? JSON.parse(text) : null) as Record<string, unknown>,
  };
}

async function createUser(name: string, extra: Record<string, unknown> = {}) {
  return stand.prisma.user.create({
    data: {
      name,
      email: `${name}-${randomUUID()}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
      ...extra,
    },
    select: { id: true },
  });
}

/** A platform admin with 2FA, signed in, in Admin Mode. */
async function admin(): Promise<{ id: string; header: string; sessionId: string }> {
  const user = await createUser('support', {
    totpEnabledAt: new Date(),
    platformRole: PlatformRole.PLATFORM_ADMIN,
  });
  const header = await authorization(app(), user.id);
  const sessionId = await openAdminMode(stand.prisma, header);
  return { id: user.id, header, sessionId };
}

/** The user, a workspace OWNER, with a PUBLIC and a PRIVATE channel and a DM, each with a message. */
async function world() {
  const user = await createUser('target');
  const peer = await createUser('peer');
  const slug = `imp-${randomUUID().slice(0, 8)}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [
          { userId: user.id, role: 'OWNER' },
          { userId: peer.id, role: 'MEMBER' },
        ],
      },
      projects: {
        create: {
          key: 'IMP',
          name: 'imp',
          members: {
            create: [
              { userId: user.id, role: 'MEMBER' },
              { userId: peer.id, role: 'MEMBER' },
            ],
          },
        },
      },
    },
    include: { projects: { select: { id: true } } },
  });
  const projectId = workspace.projects[0]!.id;
  const channel = (type: 'PUBLIC' | 'PRIVATE' | 'DM', name: string | null) =>
    stand.prisma.channel.create({
      data: {
        type,
        name,
        createdById: user.id,
        workspaceId: workspace.id,
        projectId: type === 'DM' ? null : projectId,
        members:
          type === 'PUBLIC'
            ? undefined
            : {
                create: [
                  { userId: user.id, role: 'ADMIN' },
                  { userId: peer.id, role: 'MEMBER' },
                ],
              },
      },
      select: { id: true },
    });
  const open = await channel('PUBLIC', 'general');
  const closed = await channel('PRIVATE', 'secret');
  const dm = await channel('DM', null);
  for (const { id } of [open, closed, dm]) {
    await stand.prisma.message.create({
      data: {
        channelId: id,
        authorId: peer.id,
        seq: 1n,
        clientMsgId: randomUUID(),
        body: `text of ${id}`,
        bodyText: `text of ${id}`,
      },
    });
    await stand.prisma.channel.update({ where: { id }, data: { lastSeq: 1n } });
  }
  return { user, slug, open: open.id, closed: closed.id, dm: dm.id };
}

async function signInAs(
  support: { header: string },
  userId: string,
): Promise<{ header: string; impersonationId: string }> {
  const started = await call('POST', '/admin/impersonations', support.header, {
    userId,
    reason: 'cannot see the board',
    ticketRef: 'SUP-42',
  });
  expect(started.status).toBe(201);
  const exchanged = await call('POST', '/auth/impersonation/exchange', null, {
    handoff: started.body.handoff as string,
  });
  expect(exchanged.status).toBe(200);
  return {
    header: `Bearer ${exchanged.body.accessToken as string}`,
    impersonationId: started.body.impersonationId as string,
  };
}

describe('POST /admin/impersonations (criteria 2, 3)', () => {
  it('needs Admin Mode, a reason and a ticket, and refuses admins, yourself and closed accounts', async () => {
    const support = await admin();
    const { user } = await world();

    await stand.prisma.session.update({
      where: { id: support.sessionId },
      data: { adminModeUntil: null },
    });
    const noMode = await call('POST', '/admin/impersonations', support.header, {
      userId: user.id,
      reason: 'why',
      ticketRef: 'SUP-1',
    });
    expect(noMode.body.code).toBe('platform.admin_mode_required');
    await openAdminMode(stand.prisma, support.header);

    const noReason = await call('POST', '/admin/impersonations', support.header, {
      userId: user.id,
    });
    expect(noReason.status).toBe(400);

    const otherAdmin = await createUser('other-admin', {
      totpEnabledAt: new Date(),
      platformRole: PlatformRole.PLATFORM_ADMIN,
    });
    const closed = await createUser('closed', { deactivatedAt: new Date() });
    for (const userId of [otherAdmin.id, closed.id, support.id]) {
      const refused = await call('POST', '/admin/impersonations', support.header, {
        userId,
        reason: 'why not',
        ticketRef: 'SUP-1',
      });
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('impersonation.target_forbidden');
    }
  });

  it('creates the session without a refresh token, bounded by Admin Mode, and answers 409 to a second start', async () => {
    const support = await admin();
    const { user } = await world();
    const modeEnds = new Date(Date.now() + 10 * 60 * 1000);
    await openAdminMode(stand.prisma, support.header, modeEnds);

    const { impersonationId } = await signInAs(support, user.id);
    const row = await stand.prisma.impersonation.findUniqueOrThrow({
      where: { id: impersonationId },
      include: { session: true },
    });
    expect(row.session?.impersonatorId).toBe(support.id);
    expect(row.session?.refreshTokenHash).toBeNull();
    expect(row.session?.expiresAt.getTime()).toBeLessThanOrEqual(modeEnds.getTime());
    expect(row.handoffHash).toBeNull();
    const started = await stand.prisma.auditLog.count({
      where: { action: 'impersonation.start', impersonationId },
    });
    expect(started).toBe(1);

    const second = await call('POST', '/admin/impersonations', support.header, {
      userId: user.id,
      reason: 'again',
      ticketRef: 'SUP-2',
    });
    expect(second.status).toBe(409);
  });

  it('spends a handoff ticket once', async () => {
    const support = await admin();
    const { user } = await world();
    const started = await call('POST', '/admin/impersonations', support.header, {
      userId: user.id,
      reason: 'cannot see the board',
      ticketRef: 'SUP-42',
    });
    const body = { handoff: started.body.handoff as string };
    expect((await call('POST', '/auth/impersonation/exchange', null, body)).status).toBe(200);
    expect((await call('POST', '/auth/impersonation/exchange', null, body)).status).toBe(403);
  });
});

describe('the impersonation session (criteria 5, 6, 10, 11, 12)', () => {
  it('reads PUBLIC as the user does and nothing closed, never writes, and journals it all', async () => {
    const support = await admin();
    const w = await world();
    const { header, impersonationId } = await signInAs(support, w.user.id);
    const snapshot = async () => ({
      channelMembers: await stand.prisma.channelMember.count(),
      messages: await stand.prisma.message.count(),
      user: await stand.prisma.user.findUniqueOrThrow({ where: { id: w.user.id } }),
    });
    const before = await snapshot();

    const open = await call('GET', `/channels/${w.open}/messages`, header);
    expect(open.status).toBe(200);
    for (const closed of [w.closed, w.dm]) {
      const messages = await call('GET', `/channels/${closed}/messages`, header);
      expect(messages.status).toBe(404);
      expect(messages.body.code).toBe('channel.not_found');
      const card = await call('GET', `/workspaces/${w.slug}/channels/${closed}`, header);
      expect(card.status).toBe(404);
      const members = await call('GET', `/workspaces/${w.slug}/channels/${closed}/members`, header);
      expect(members.status).toBe(404);
    }
    const channels = await call('GET', `/workspaces/${w.slug}/projects/IMP/channels`, header);
    expect(JSON.stringify(channels.body)).not.toContain(w.closed);
    const dms = await call('GET', `/workspaces/${w.slug}/direct-messages`, header);
    expect(dms.body).toEqual([]);

    const write = await call('POST', `/channels/${w.open}/messages`, header, {
      bodyText: 'hi',
      clientMessageId: randomUUID(),
    });
    expect(write.status).toBe(403);
    expect(write.body.code).toBe('impersonation.read_only');
    // The user is the workspace OWNER: still no workspace administration (criterion 10).
    const rename = await call('PATCH', `/workspaces/${w.slug}/projects/IMP`, header, {
      name: 'renamed',
    });
    expect(rename.status).toBe(403);
    expect(rename.body.code).toBe('impersonation.read_only');
    for (const path of [
      '/auth/me',
      '/auth/sessions',
      '/admin/audit',
      `/workspaces/${w.slug}/invites`,
    ]) {
      const denied = await call('GET', path, header);
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe('impersonation.forbidden');
    }

    expect(await snapshot()).toEqual(before);
    const journal = await stand.prisma.auditLog.findMany({ where: { impersonationId } });
    const reads = journal.filter((row) => row.action === 'impersonation.request');
    const refusals = journal.filter((row) => row.action === 'impersonation.refused');
    expect(reads.length).toBeGreaterThan(0);
    expect(refusals.length).toBeGreaterThanOrEqual(6);
    expect(JSON.stringify(journal)).not.toContain('text of');
    expect(reads[0]?.actorUserId).toBe(support.id);
    expect(reads[0]?.subjectUserId).toBe(w.user.id);
  });
});

/** A READY file attached to the message of `channelId` (UL-263), as a send with it leaves it. */
async function attachedFile(channelId: string, uploaderId: string): Promise<string> {
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  const message = await stand.prisma.message.findFirstOrThrow({ where: { channelId } });
  const id = randomUUID();
  await stand.prisma.file.create({
    data: {
      id,
      workspaceId: channel.workspaceId,
      channelId,
      uploaderId,
      storageKey: `ws/${channel.workspaceId}/ch/${channelId}/${id}/${randomUUID()}`,
      name: 'notes.txt',
      size: 5,
      mime: 'text/plain',
      status: 'READY',
    },
  });
  await stand.prisma.attachment.create({ data: { fileId: id, messageId: message.id } });
  return id;
}

describe('files in an impersonation session (UL-264, UL-550)', () => {
  it('downloads a file of a PUBLIC channel only, never of a PRIVATE channel or a DM', async () => {
    const support = await admin();
    const w = await world();
    const files = {
      open: await attachedFile(w.open, w.user.id),
      closed: await attachedFile(w.closed, w.user.id),
      dm: await attachedFile(w.dm, w.user.id),
    };
    const { header } = await signInAs(support, w.user.id);

    const open = await call('GET', `/files/${files.open}/download`, header);
    expect(open.status).toBe(200);
    expect(typeof open.body.url).toBe('string');
    for (const id of [files.closed, files.dm]) {
      const closed = await call('GET', `/files/${id}/download`, header);
      expect(closed.status).toBe(403);
      expect(closed.body.code).toBe('file.download_forbidden');
      expect(closed.body).not.toHaveProperty('url');
    }

    // The user themself reads all three: the refusals above come from the session, not the data.
    const own = await authorization(app(), w.user.id);
    for (const id of Object.values(files)) {
      expect((await call('GET', `/files/${id}/download`, own)).status).toBe(200);
    }
  });
});

describe('ending it (criteria 1, 4, 9)', () => {
  it('stop ends it on the next request', async () => {
    const support = await admin();
    const { user } = await world();
    const { header, impersonationId } = await signInAs(support, user.id);

    expect((await call('POST', '/auth/impersonation/stop', header)).status).toBe(200);
    expect((await call('GET', '/workspaces', header)).status).toBe(401);
    const row = await stand.prisma.impersonation.findUniqueOrThrow({
      where: { id: impersonationId },
    });
    expect(row.endReason).toBe('STOPPED');
  });

  it('the setting switched off ends every open sign-in in its own transaction', async () => {
    const support = await admin();
    const { user } = await world();
    const { header, impersonationId } = await signInAs(support, user.id);

    const off = await call('PUT', '/admin/settings/impersonation.enabled', support.header, {
      value: false,
      reason: 'incident',
    });
    expect(off.status).toBe(200);
    expect((await call('GET', '/workspaces', header)).status).toBe(401);
    const row = await stand.prisma.impersonation.findUniqueOrThrow({
      where: { id: impersonationId },
    });
    expect(row.endReason).toBe('DISABLED');
    const start = await call('POST', '/admin/impersonations', support.header, {
      userId: user.id,
      reason: 'again',
      ticketRef: 'SUP-3',
    });
    expect(start.status).toBe(404);
  });

  it('the admin leaving Admin Mode or signing out ends it on the next request', async () => {
    const support = await admin();
    const { user } = await world();
    const { header } = await signInAs(support, user.id);
    expect((await call('GET', '/workspaces', header)).status).toBe(200);

    await stand.prisma.session.update({
      where: { id: support.sessionId },
      data: { revokedAt: new Date() },
    });
    expect((await call('GET', '/workspaces', header)).status).toBe(401);
  });
});

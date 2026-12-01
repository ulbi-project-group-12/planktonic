// Open channels over the API (UL-178): who creates, lists and reads them, and who gets 404.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import {
  ChannelInviteResponseSchema,
  ChannelMembersResponseSchema,
  ChannelNameConflictResponseSchema,
  ChannelResponseSchema,
  ListChannelsResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import {
  ChannelRole,
  ChannelType,
  ProjectRole,
  WsRole,
} from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function createUser(name: string) {
  return stand.prisma.user.create({
    data: { name, email: `${name}@users.invalid`, passwordHash: '!' },
    select: { id: true },
  });
}

/**
 * One workspace "team" whose owner is the seeded author; one project WEB whose members are the
 * author and `member`. `wsMember` and `wsAdmin` belong to the workspace but not to the project,
 * `outsider` to nothing.
 */
async function setupProject() {
  const member = await createUser('member');
  const wsMember = await createUser('ws-member');
  const wsAdmin = await createUser('ws-admin');
  const outsider = await createUser('outsider');
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: 'Team',
      slug: 'team',
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER },
          { userId: member.id, role: WsRole.MEMBER },
          { userId: wsMember.id, role: WsRole.MEMBER },
          { userId: wsAdmin.id, role: WsRole.ADMIN },
        ],
      },
    },
    select: { id: true, slug: true },
  });
  const project = await stand.prisma.project.create({
    data: {
      workspaceId: workspace.id,
      key: 'WEB',
      name: 'Website',
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: ProjectRole.MEMBER },
          { userId: member.id, role: ProjectRole.MEMBER },
        ],
      },
    },
    select: { id: true, key: true },
  });
  return { workspace, project, member, wsMember, wsAdmin, outsider };
}

/** Any channel request: `path` starts at `/workspaces/...`. */
async function api(
  userId: string | null,
  path: string,
  init: { body?: unknown; method?: 'DELETE' } = {},
): Promise<Response> {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api${path}`, {
    method: init.method ?? ('body' in init ? 'POST' : 'GET'),
    headers: {
      ...(userId ? { authorization: await authorization(app, userId) } : {}),
      ...('body' in init ? { 'content-type': 'application/json' } : {}),
    },
    ...('body' in init ? { body: JSON.stringify(init.body) } : {}),
  });
}

const LIST = '/workspaces/team/projects/WEB/channels';
const byId = (channelId: string, slug = 'team') => `/workspaces/${slug}/channels/${channelId}`;

async function createChannel(userId: string, body: unknown = { name: 'General' }) {
  const response = await api(userId, LIST, { body });
  expect(response.status).toBe(201);
  return ChannelResponseSchema.parse(await response.json());
}

describe('POST /api/workspaces/:slug/projects/:key/channels', () => {
  it('creates a public channel and makes its creator the channel admin', async () => {
    const { member } = await setupProject();
    const response = await api(member.id, LIST, {
      body: { name: '  General  ', description: '  Team talk  ' },
    });

    expect(response.status).toBe(201);
    const channel = ChannelResponseSchema.parse(await response.json());
    expect(channel).toMatchObject({ name: 'General', description: 'Team talk', type: 'PUBLIC' });
    expect(
      await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } }),
    ).toMatchObject({ createdById: member.id });
    expect(await stand.prisma.channelMember.findMany({ where: { channelId: channel.id } })).toEqual(
      [{ channelId: channel.id, userId: member.id, role: ChannelRole.ADMIN }],
    );
  });

  it('returns 401 without an access token', async () => {
    await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID);
    const responses = await Promise.all([
      api(null, LIST),
      api(null, LIST, { body: { name: 'Other' } }),
      api(null, byId(channel.id)),
      api(null, `/channels/${channel.id}/messages`),
    ]);
    expect(responses.map(({ status }) => status)).toEqual([401, 401, 401, 401]);
  });

  it('answers 409 when the project already has a channel with that name', async () => {
    const { member } = await setupProject();
    await createChannel(member.id, { name: 'General' });

    const conflict = await api(member.id, LIST, { body: { name: '  general ' } });
    expect(conflict.status).toBe(409);
    expect(ChannelNameConflictResponseSchema.parse(await conflict.json()).issues[0]?.path).toBe(
      'name',
    );
    expect(await stand.prisma.channel.count()).toBe(1);
  });

  it('answers 400 for invalid fields', async () => {
    await setupProject();
    const invalid = [
      { name: '   ' },
      { name: 'x'.repeat(81) },
      { name: 'ok', description: 'x'.repeat(1001) },
      { name: 'has\u0000nul' },
      { description: 'no name' },
      { name: 'Direct message', type: 'DM' },
      { name: 'Group chat', type: 'GROUP' },
    ];
    for (const body of invalid) {
      const response = await api(DEFAULT_AUTHOR_ID, LIST, { body });
      expect(response.status).toBe(400);
      expect(ValidationErrorResponse.safeParse(await response.json()).success).toBe(true);
    }
    expect(await stand.prisma.channel.count()).toBe(0);
  });
});

describe('POST /api/workspaces/:slug/channels/:channelId/invites', () => {
  it('lets a channel admin invite a project member without granting access yet', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID, { name: 'Private', type: 'PRIVATE' });
    const path = `${byId(channel.id)}/invites`;
    const body = { recipientId: member.id };
    const response = await api(DEFAULT_AUTHOR_ID, path, { body });
    expect(response.status).toBe(201);
    const invite = ChannelInviteResponseSchema.parse(await response.json());
    expect(invite.recipientId).toBe(member.id);
    expect(Date.parse(invite.expiresAt)).toBeGreaterThan(Date.now());
    expect(await stand.prisma.channelInvite.count({ where: { channelId: channel.id } })).toBe(1);

    const retry = await api(DEFAULT_AUTHOR_ID, path, { body });
    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual(invite);

    const listed = await api(member.id, LIST);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([]);
    expect((await api(member.id, byId(channel.id))).status).toBe(404);

    await stand.prisma.channelInvite.update({
      where: { id: invite.id },
      data: { expiresAt: new Date(0) },
    });
    const reissued = await api(DEFAULT_AUTHOR_ID, path, { body });
    expect(reissued.status).toBe(201);
    expect(ChannelInviteResponseSchema.parse(await reissued.json()).id).not.toBe(invite.id);
  });

  it('rejects invitations by non-admins and for users outside the project', async () => {
    const { member, wsMember } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID, { name: 'Private', type: 'PRIVATE' });
    const path = `${byId(channel.id)}/invites`;

    const excluded = await api(DEFAULT_AUTHOR_ID, path, { body: { recipientId: wsMember.id } });
    expect(excluded.status).toBe(404);
    expect(await excluded.json()).toMatchObject({ code: 'channel.invite_recipient_not_found' });

    const body = { recipientId: DEFAULT_AUTHOR_ID };
    const hidden = await api(member.id, path, { body });
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toMatchObject({ code: 'channel.not_found' });

    await stand.prisma.channelMember.create({
      data: { channelId: channel.id, userId: member.id, role: ChannelRole.MEMBER },
    });
    expect((await api(member.id, path, { body })).status).toBe(403);
    expect((await api(DEFAULT_AUTHOR_ID, path, { body })).status).toBe(409);
    expect(await stand.prisma.channelInvite.count()).toBe(0);
  });
});

async function setupInvite() {
  const { member, project } = await setupProject();
  const channel = await createChannel(DEFAULT_AUTHOR_ID, { name: 'Private', type: 'PRIVATE' });
  const response = await api(DEFAULT_AUTHOR_ID, `${byId(channel.id)}/invites`, {
    body: { recipientId: member.id },
  });
  expect(response.status).toBe(201);
  const invite = ChannelInviteResponseSchema.parse(await response.json());
  const path = `${byId(channel.id)}/invites/${invite.id}/accept`;
  return { member, project, channel, invite, path };
}

describe('POST /api/workspaces/:slug/channels/:channelId/invites/:inviteId/accept', () => {
  it('lets only the recipient accept and gives them access as a channel member', async () => {
    const { member, channel, invite, path } = await setupInvite();
    expect((await api(DEFAULT_AUTHOR_ID, path, { body: {} })).status).toBe(404);

    const attempts = await Promise.all([
      api(member.id, path, { body: {} }),
      api(member.id, path, { body: {} }),
    ]);
    expect(attempts.map(({ status }) => status).sort()).toEqual([200, 404]);
    const accepted = attempts.find(({ status }) => status === 200)!;
    expect(ChannelResponseSchema.parse(await accepted.json())).toEqual(channel);
    expect(await stand.prisma.channelInvite.count({ where: { id: invite.id } })).toBe(0);
    expect(
      await stand.prisma.channelMember.findUnique({
        where: { channelId_userId: { channelId: channel.id, userId: member.id } },
      }),
    ).toMatchObject({ role: ChannelRole.MEMBER });

    const listed = await api(member.id, LIST);
    expect(listed.status).toBe(200);
    expect(ListChannelsResponseSchema.parse(await listed.json())).toEqual([channel]);
    expect((await api(member.id, byId(channel.id))).status).toBe(200);
  });

  it('rejects expired invitations without adding the recipient', async () => {
    const { member, channel, invite, path } = await setupInvite();
    await stand.prisma.channelInvite.update({
      where: { id: invite.id },
      data: { expiresAt: new Date(0) },
    });
    const expired = await api(member.id, path, { body: {} });
    expect(expired.status).toBe(410);
    expect(await expired.json()).toMatchObject({ code: 'invite.expired' });
    expect((await api(member.id, byId(channel.id))).status).toBe(404);
  });

  it('checks that the recipient still belongs to the project when accepting', async () => {
    const { member, project, path } = await setupInvite();
    await stand.prisma.projectMember.delete({
      where: { projectId_userId: { projectId: project.id, userId: member.id } },
    });
    expect((await api(member.id, path, { body: {} })).status).toBe(404);
    expect(await stand.prisma.channelMember.count({ where: { userId: member.id } })).toBe(0);
  });
});

describe('GET /api/workspaces/:slug/channels/:channelId/members', () => {
  it('only shows the roster to channel members and reports admin actions', async () => {
    const { member, channel, path } = await setupInvite();
    const roster = `${byId(channel.id)}/members`;
    expect((await api(member.id, roster)).status).toBe(404);
    const beforeAccepting = await api(DEFAULT_AUTHOR_ID, roster);
    expect(beforeAccepting.status).toBe(200);
    expect(
      ChannelMembersResponseSchema.parse(await beforeAccepting.json()).inviteCandidates,
    ).toEqual([{ userId: member.id, name: 'member' }]);
    expect((await api(member.id, path, { body: {} })).status).toBe(200);

    const asAdmin = await api(DEFAULT_AUTHOR_ID, roster);
    expect(asAdmin.status).toBe(200);
    const adminView = ChannelMembersResponseSchema.parse(await asAdmin.json());
    expect(adminView.canInvite).toBe(true);
    expect(adminView.inviteCandidates).toEqual([]);
    expect(adminView.members).toHaveLength(2);
    expect(adminView.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: DEFAULT_AUTHOR_ID, role: 'ADMIN', canRemove: false }),
        expect.objectContaining({
          userId: member.id,
          name: 'member',
          role: 'MEMBER',
          canRemove: true,
        }),
      ]),
    );

    const asMember = await api(member.id, roster);
    expect(asMember.status).toBe(200);
    expect(ChannelMembersResponseSchema.parse(await asMember.json())).toEqual({
      canInvite: false,
      inviteCandidates: [],
      members: adminView.members.map((entry) => ({ ...entry, canRemove: false })),
    });
  });
});

describe('DELETE /api/workspaces/:slug/channels/:channelId/members/:userId', () => {
  it('lets the channel admin remove a member and immediately revokes HTTP access', async () => {
    const { member, channel, path } = await setupInvite();
    expect((await api(member.id, path, { body: {} })).status).toBe(200);
    expect((await api(member.id, byId(channel.id))).status).toBe(200);

    const remove = (actorId: string, targetId: string) =>
      api(actorId, `${byId(channel.id)}/members/${targetId}`, { method: 'DELETE' });

    expect((await remove(member.id, DEFAULT_AUTHOR_ID)).status).toBe(403);
    expect((await remove(DEFAULT_AUTHOR_ID, DEFAULT_AUTHOR_ID.toUpperCase())).status).toBe(403);
    expect((await remove(DEFAULT_AUTHOR_ID, member.id)).status).toBe(204);

    const listed = await api(member.id, LIST);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([]);
    expect((await api(member.id, byId(channel.id))).status).toBe(404);
    expect((await api(DEFAULT_AUTHOR_ID, byId(channel.id))).status).toBe(200);

    const retry = await remove(DEFAULT_AUTHOR_ID, member.id);
    expect(retry.status).toBe(404);
    expect(await retry.json()).toMatchObject({ code: 'channel.member_not_found' });
  });
});

describe('channel visibility', () => {
  it('only shows a private channel in the list and by id to a channel member', async () => {
    const { member } = await setupProject();
    const publicChannel = await createChannel(DEFAULT_AUTHOR_ID);
    const privateChannel = await createChannel(DEFAULT_AUTHOR_ID, {
      name: 'Private discussion',
      type: ChannelType.PRIVATE,
    });
    expect(privateChannel.type).toBe(ChannelType.PRIVATE);
    expect(
      await stand.prisma.channelMember.findMany({ where: { channelId: privateChannel.id } }),
    ).toEqual([
      { channelId: privateChannel.id, userId: DEFAULT_AUTHOR_ID, role: ChannelRole.ADMIN },
    ]);

    const projectMemberList = await api(member.id, LIST);
    expect(projectMemberList.status).toBe(200);
    expect(ListChannelsResponseSchema.parse(await projectMemberList.json())).toEqual([
      publicChannel,
    ]);
    expect((await api(member.id, byId(privateChannel.id))).status).toBe(404);

    const channelMemberList = await api(DEFAULT_AUTHOR_ID, LIST);
    expect(channelMemberList.status).toBe(200);
    expect(ListChannelsResponseSchema.parse(await channelMemberList.json())).toContainEqual(
      expect.objectContaining({ id: privateChannel.id, type: ChannelType.PRIVATE }),
    );

    const opened = await api(DEFAULT_AUTHOR_ID, byId(privateChannel.id));
    expect(opened.status).toBe(200);
    expect(ChannelResponseSchema.parse(await opened.json())).toMatchObject({
      id: privateChannel.id,
      type: ChannelType.PRIVATE,
    });
  });

  it('shows the channel to every project member, in the list and by id', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id, {
      name: 'General',
      description: 'Team talk',
    });

    const listed = await api(DEFAULT_AUTHOR_ID, LIST);
    expect(listed.status).toBe(200);
    expect(ListChannelsResponseSchema.parse(await listed.json())).toEqual([channel]);

    const opened = await api(member.id, byId(channel.id));
    expect(opened.status).toBe(200);
    expect(ChannelResponseSchema.parse(await opened.json())).toEqual(channel);
  });

  it('hides the channel from a workspace member who is not in the project', async () => {
    const { wsMember } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID);

    expect((await api(wsMember.id, LIST)).status).toBe(404);
    expect((await api(wsMember.id, byId(channel.id))).status).toBe(404);
    expect((await api(wsMember.id, LIST, { body: { name: 'Other' } })).status).toBe(404);
  });

  it('hides the channel from an outsider, even one left in channel_members', async () => {
    const { outsider } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID);
    await stand.prisma.channelMember.create({
      data: { channelId: channel.id, userId: outsider.id, role: ChannelRole.MEMBER },
    });

    expect((await api(outsider.id, LIST)).status).toBe(404);
    expect((await api(outsider.id, byId(channel.id))).status).toBe(404);
    expect((await api(outsider.id, LIST, { body: { name: 'Other' } })).status).toBe(404);
  });

  it('shows a workspace admin an empty project list but not the channel itself', async () => {
    const { wsAdmin } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID);

    const listed = await api(wsAdmin.id, LIST);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([]);
    expect((await api(wsAdmin.id, byId(channel.id))).status).toBe(404);
    // The project is visible to an admin, but creating channels is a project member's right.
    expect((await api(wsAdmin.id, LIST, { body: { name: 'Other' } })).status).toBe(403);
  });

  it('keeps channels inside their workspace and project', async () => {
    await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID);
    await stand.prisma.workspace.create({
      data: {
        name: 'Other team',
        slug: 'other-team',
        members: { create: { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER } },
      },
    });

    // The author may read the channel, so only the slug check can answer 404 here.
    expect((await api(DEFAULT_AUTHOR_ID, byId(channel.id))).status).toBe(200);
    expect((await api(DEFAULT_AUTHOR_ID, byId(channel.id, 'other-team'))).status).toBe(404);
    expect((await api(DEFAULT_AUTHOR_ID, byId(randomUUID()))).status).toBe(404);
    expect(
      (await api(DEFAULT_AUTHOR_ID, '/workspaces/team/projects/MISSING/channels')).status,
    ).toBe(404);
  });
});

describe('/api/channels/:id/messages', () => {
  it('denies reads and writes to anyone who cannot read the channel', async () => {
    const { member, wsMember, outsider } = await setupProject();
    const channel = await createChannel(member.id);
    const app = stand.apps[0]!;
    const url = `${await app.getUrl()}/api/channels/${channel.id}/messages`;
    const as = async (userId: string, method: 'GET' | 'POST') =>
      fetch(url, {
        method,
        headers: {
          authorization: await authorization(app, userId),
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        ...(method === 'POST'
          ? { body: JSON.stringify({ clientMsgId: randomUUIDv7(), body: 'hi' }) }
          : {}),
      });

    expect((await as(member.id, 'GET')).status).toBe(200);
    expect((await as(member.id, 'POST')).status).toBe(201);
    expect((await as(wsMember.id, 'GET')).status).toBe(404);
    expect((await as(wsMember.id, 'POST')).status).toBe(404);
    expect((await as(outsider.id, 'GET')).status).toBe(404);
    expect((await as(outsider.id, 'POST')).status).toBe(404);
  });
});

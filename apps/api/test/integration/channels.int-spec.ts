// Open channels over the API (UL-178, UL-180): create, read, update, archive and permissions.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import {
  ChannelInviteResponseSchema,
  ChannelMembersResponseSchema,
  ChannelDetailsResponseSchema,
  ChannelNameConflictResponseSchema,
  ChannelResponseSchema,
  CreateGroupConversationResponseSchema,
  CreateInviteResponseSchema,
  ListChannelInvitesResponseSchema,
  ListChannelsResponseSchema,
  ListDirectMessagesResponseSchema,
  ListGroupConversationsResponseSchema,
  OpenDirectMessageResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  ChannelRole,
  ChannelType,
  Prisma,
  ProjectRole,
  WsRole,
} from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { ChannelsRepository } from '../../src/modules/channels/channels.repository.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { AccessService } from '../../src/core/access/access.service.js';
import { RealtimeService } from '../../src/modules/realtime/realtime.service.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function createUser(name: string) {
  return stand.prisma.user.create({
    data: { emailVerifiedAt: new Date(), name, email: `${name}@users.invalid`, passwordHash: '!' },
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
  init: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown } = {},
): Promise<Response> {
  const app = stand.apps[0]!;
  const method = init.method ?? ('body' in init ? 'POST' : 'GET');
  return fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: {
      ...(userId ? { authorization: await authorization(app, userId) } : {}),
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

const LIST = '/workspaces/team/projects/WEB/channels';
/** The unread state of a channel nobody has written in yet (UL-229). */
const NOTHING_UNREAD = { lastReadSeq: '0', unreadCount: 0, mentionCount: 0 };
const byId = (channelId: string, slug = 'team') => `/workspaces/${slug}/channels/${channelId}`;
const directMessages = '/workspaces/team/direct-messages';

async function openDirectMessage(actorId: string, userId: string, path = directMessages) {
  const response = await api(actorId, path, { body: { userId } });
  expect(response.status).toBe(200);
  return OpenDirectMessageResponseSchema.parse(await response.json()).channelId;
}

describe('workspace group creation (UL-182)', () => {
  const groups = '/workspaces/team/group-conversations';

  it('creates a group readable only by the creator and the selected workspace members', async () => {
    const { workspace, member, wsMember, wsAdmin, outsider } = await setupProject();
    const response = await api(DEFAULT_AUTHOR_ID, groups, {
      body: { userIds: [member.id.toUpperCase(), wsMember.id] },
    });

    expect(response.status).toBe(201);
    const { channelId } = CreateGroupConversationResponseSchema.parse(await response.json());
    const channel = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: channelId },
      include: { members: true },
    });
    expect(channel).toMatchObject({
      workspaceId: workspace.id,
      projectId: null,
      createdById: DEFAULT_AUTHOR_ID,
      type: ChannelType.GROUP,
    });
    expect(channel.members.map(({ userId }) => userId).sort()).toEqual(
      [DEFAULT_AUTHOR_ID, member.id, wsMember.id].sort(),
    );

    const participantIds = [DEFAULT_AUTHOR_ID, member.id, wsMember.id];
    for (const userId of participantIds) {
      const details = await api(userId, byId(channelId));
      expect(details.status).toBe(200);
      const { groupParticipants, directMessagePeer } = ChannelDetailsResponseSchema.parse(
        await details.json(),
      );
      expect(directMessagePeer).toBeUndefined();
      expect(groupParticipants?.map((participant) => participant.userId).sort()).toEqual(
        participantIds.filter((id) => id !== userId).sort(),
      );
      const list = await api(userId, groups);
      expect(list.status).toBe(200);
      const [group] = ListGroupConversationsResponseSchema.parse(await list.json());
      expect(group?.channelId).toBe(channelId);
      expect(group?.participants.map((participant) => participant.userId).sort()).toEqual(
        participantIds.filter((id) => id !== userId).sort(),
      );
      expect(group?.participants.every((participant) => participant.active)).toBe(true);
    }
    for (const userId of [wsAdmin.id, outsider.id]) {
      expect((await api(userId, byId(channelId))).status).toBe(404);
    }
    const nonParticipantList = await api(wsAdmin.id, groups);
    expect(nonParticipantList.status).toBe(200);
    expect(await nonParticipantList.json()).toEqual([]);
    expect((await api(outsider.id, groups)).status).toBe(404);

    const removed = await api(DEFAULT_AUTHOR_ID, `/workspaces/team/members/${member.id}`, {
      method: 'DELETE',
    });
    expect(removed.status).toBe(204);
    expect((await api(member.id, groups)).status).toBe(404);
    expect((await api(member.id, byId(channelId))).status).toBe(404);
    expect((await api(wsMember.id, byId(channelId))).status).toBe(200);

    const invite = await api(DEFAULT_AUTHOR_ID, '/workspaces/team/invites', {
      body: { role: 'MEMBER' },
    });
    expect(invite.status).toBe(201);
    const { token } = CreateInviteResponseSchema.parse(await invite.json());
    const publish = vi.spyOn(stand.apps[0]!.get(RealtimeService), 'publishToChannel');
    try {
      const accepted = await api(member.id, '/invites/accept', { body: { token } });
      expect(accepted.status).toBe(200);
      expect(publish).toHaveBeenCalledWith(channelId, 'direct-messages:changed', {
        workspaceSlug: 'team',
        channelId,
      });
    } finally {
      publish.mockRestore();
    }
    const restored = await api(member.id, groups);
    expect(restored.status).toBe(200);
    expect(ListGroupConversationsResponseSchema.parse(await restored.json())).toMatchObject([
      { channelId },
    ]);
  });

  it('creates separate conversations for the same participants', async () => {
    const { member, wsMember } = await setupProject();
    const body = { userIds: [member.id, wsMember.id] };

    const first = await api(DEFAULT_AUTHOR_ID, groups, { body });
    const second = await api(DEFAULT_AUTHOR_ID, groups, { body });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const { channelId: firstId } = CreateGroupConversationResponseSchema.parse(await first.json());
    const { channelId: secondId } = CreateGroupConversationResponseSchema.parse(
      await second.json(),
    );
    expect(secondId).not.toBe(firstId);

    const list = await api(member.id, groups);
    expect(list.status).toBe(200);
    const conversations = ListGroupConversationsResponseSchema.parse(await list.json());
    expect(conversations.map(({ channelId }) => channelId).sort()).toEqual(
      [firstId, secondId].sort(),
    );
  });

  it('rejects outsiders and selecting the creator without leaving a partial group', async () => {
    const { workspace, member, wsMember, outsider } = await setupProject();
    const invalid = await api(DEFAULT_AUTHOR_ID, groups, {
      body: { userIds: [DEFAULT_AUTHOR_ID, member.id, wsMember.id] },
    });
    expect(invalid.status).toBe(400);
    const missingMember = await api(DEFAULT_AUTHOR_ID, groups, {
      body: { userIds: [member.id, outsider.id] },
    });
    expect(missingMember.status).toBe(404);
    const missingActor = await api(outsider.id, groups, {
      body: { userIds: [member.id, wsMember.id] },
    });
    expect(missingActor.status).toBe(404);
    expect(
      await stand.prisma.channel.count({
        where: { workspaceId: workspace.id, type: ChannelType.GROUP },
      }),
    ).toBe(0);
  });
});

describe('leaving a group conversation (UL-475)', () => {
  const groups = '/workspaces/team/group-conversations';
  const leave = (userId: string | null, channelId: string, slug = 'team') =>
    api(userId, `${byId(channelId, slug)}/leave`, { method: 'POST' });

  async function createGroup(userIds: string[]) {
    const response = await api(DEFAULT_AUTHOR_ID, groups, { body: { userIds } });
    expect(response.status).toBe(201);
    return CreateGroupConversationResponseSchema.parse(await response.json()).channelId;
  }

  async function participantsSeenBy(userId: string, channelId: string) {
    const details = await api(userId, byId(channelId));
    expect(details.status).toBe(200);
    const { groupParticipants } = ChannelDetailsResponseSchema.parse(await details.json());
    const list = await api(userId, groups);
    expect(list.status).toBe(200);
    const [group] = ListGroupConversationsResponseSchema.parse(await list.json());
    expect(group?.channelId).toBe(channelId);
    const fromList = group?.participants.map((participant) => participant.userId).sort();
    expect(groupParticipants?.map((participant) => participant.userId).sort()).toEqual(fromList);
    return fromList;
  }

  it('removes the leaver from the group while the others keep it and its history', async () => {
    const { member, wsMember } = await setupProject();
    const channelId = await createGroup([member.id, wsMember.id]);
    const messagePath = `/channels/${channelId}/messages`;
    const message = () => ({ clientMsgId: randomUUIDv7(), body: 'Hello' });
    expect((await api(member.id, messagePath, { body: message() })).status).toBe(201);

    const realtime = stand.apps[0]!.get(RealtimeService);
    const publish = vi.spyOn(realtime, 'publish');
    const publishToChannel = vi.spyOn(realtime, 'publishToChannel');
    try {
      expect((await leave(member.id, channelId)).status).toBe(204);
      expect(publish.mock.calls).toEqual([
        [`user:${member.id}`, 'channel:removed', { channelIds: [channelId] }],
      ]);
      expect(publishToChannel.mock.calls).toEqual([
        [channelId, 'direct-messages:changed', { workspaceSlug: 'team', channelId }],
      ]);
    } finally {
      publish.mockRestore();
      publishToChannel.mockRestore();
    }

    // The readers `publishToChannel` reads after the commit: every live session of the others,
    // none of the leaver's (each request above signed in with a session of its own).
    const sessionsOf = async (userId: string) =>
      (await stand.prisma.session.findMany({ where: { userId }, select: { id: true } })).map(
        ({ id }) => id,
      );
    const readers = await stand.apps[0]!.get(AccessService).listReaderSessionIds(channelId);
    const leaverSessions = await sessionsOf(member.id);
    expect(leaverSessions.length).toBeGreaterThan(0);
    expect(readers.filter((id) => leaverSessions.includes(id))).toEqual([]);
    const otherSessions = [
      ...(await sessionsOf(DEFAULT_AUTHOR_ID)),
      ...(await sessionsOf(wsMember.id)),
    ];
    expect(otherSessions.length).toBeGreaterThan(0);
    expect([...readers].sort()).toEqual(otherSessions.sort());

    // The leaver no longer sees, reads or writes the group, and cannot leave it twice.
    const leaverList = await api(member.id, groups);
    expect(leaverList.status).toBe(200);
    expect(await leaverList.json()).toEqual([]);
    expect((await api(member.id, byId(channelId))).status).toBe(404);
    expect((await api(member.id, messagePath)).status).toBe(404);
    expect((await api(member.id, messagePath, { body: message() })).status).toBe(404);
    const again = await leave(member.id, channelId);
    expect(again.status).toBe(404);
    expect(await again.json()).toMatchObject({ code: 'channel.not_found' });

    // The others go on with the updated participant list and the history.
    await expect(participantsSeenBy(DEFAULT_AUTHOR_ID, channelId)).resolves.toEqual([wsMember.id]);
    await expect(participantsSeenBy(wsMember.id, channelId)).resolves.toEqual([DEFAULT_AUTHOR_ID]);
    const feed = await api(wsMember.id, messagePath);
    expect(feed.status).toBe(200);
    expect(await feed.json()).toMatchObject({ messages: [{ body: 'Hello' }] });
    expect((await api(DEFAULT_AUTHOR_ID, messagePath, { body: message() })).status).toBe(201);
  });

  it('answers 404 to non-participants, other workspaces and removed workspace members', async () => {
    const { member, wsMember, wsAdmin, outsider } = await setupProject();
    const channelId = await createGroup([member.id, wsMember.id]);
    // A real second workspace the participant belongs to: its slug must not reach this group.
    await stand.prisma.workspace.create({
      data: {
        slug: 'other-team',
        name: 'Other team',
        members: { create: [{ userId: member.id, role: WsRole.OWNER }] },
      },
    });

    expect((await leave(null, channelId)).status).toBe(401);
    for (const response of [
      await leave(wsAdmin.id, channelId),
      await leave(outsider.id, channelId),
      await leave(member.id, channelId, 'other-team'),
      await leave(member.id, randomUUIDv7()),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'channel.not_found' });
    }

    // Removed from the workspace, a participant has no access to the group (ADR-0002 §5), so
    // there is nothing to leave; their membership stays for a rejoin.
    expect(
      (await api(DEFAULT_AUTHOR_ID, `/workspaces/team/members/${member.id}`, { method: 'DELETE' }))
        .status,
    ).toBe(204);
    expect((await leave(member.id, channelId)).status).toBe(404);
    expect(
      (
        await stand.prisma.channelMember.findMany({
          where: { channelId },
          select: { userId: true },
        })
      )
        .map(({ userId }) => userId)
        .sort(),
    ).toEqual([DEFAULT_AUTHOR_ID, member.id, wsMember.id].sort());
  });

  it('keeps the group and its history when the last participant leaves', async () => {
    const { member, wsMember } = await setupProject();
    const channelId = await createGroup([member.id, wsMember.id]);
    for (const userId of [member.id, wsMember.id, DEFAULT_AUTHOR_ID]) {
      expect((await leave(userId, channelId)).status).toBe(204);
    }
    expect(await stand.prisma.channelMember.count({ where: { channelId } })).toBe(0);
    await expect(
      stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } }),
    ).resolves.toMatchObject({ type: ChannelType.GROUP, archivedAt: null });
    for (const userId of [member.id, wsMember.id, DEFAULT_AUTHOR_ID]) {
      expect((await api(userId, byId(channelId))).status).toBe(404);
    }
  });
});

describe('workspace direct messages (UL-181)', () => {
  it('opens the same DM from both directions concurrently and keeps one channel per workspace', async () => {
    const { workspace, wsMember } = await setupProject();
    const [first, second] = await Promise.all([
      openDirectMessage(DEFAULT_AUTHOR_ID, wsMember.id.toUpperCase()),
      openDirectMessage(wsMember.id, DEFAULT_AUTHOR_ID),
    ]);

    expect(second).toBe(first);
    await expect(openDirectMessage(DEFAULT_AUTHOR_ID, wsMember.id)).resolves.toBe(first);
    const channels = await stand.prisma.channel.findMany({
      where: { workspaceId: workspace.id, type: ChannelType.DM },
      include: { members: true },
    });
    expect(channels).toHaveLength(1);
    const participants = [DEFAULT_AUTHOR_ID, wsMember.id].sort();
    expect(channels[0]).toMatchObject({
      id: first,
      projectId: null,
      name: null,
      dmKey: [workspace.id, ...participants].join(':'),
    });
    expect(
      channels[0]?.members
        .map(({ userId, role }) => ({ userId, role }))
        .sort((left, right) => left.userId.localeCompare(right.userId)),
    ).toEqual(participants.map((userId) => ({ userId, role: ChannelRole.MEMBER })));

    await stand.prisma.workspace.create({
      data: {
        slug: 'other-team',
        name: 'Other team',
        members: {
          create: [
            { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER },
            { userId: wsMember.id, role: WsRole.MEMBER },
          ],
        },
      },
    });
    const other = await openDirectMessage(
      DEFAULT_AUTHOR_ID,
      wsMember.id,
      '/workspaces/other-team/direct-messages',
    );
    expect(other).not.toBe(first);
    expect((await api(DEFAULT_AUTHOR_ID, byId(first, 'other-team'))).status).toBe(404);
  });

  it('answers the loser of the dm_key insert race with the committed winner', async () => {
    const { workspace, member } = await setupProject();
    const participants = [DEFAULT_AUTHOR_ID, member.id].sort();
    const dmKey = [workspace.id, ...participants].join(':');

    let opening: Promise<Response> | undefined;
    let winner: string | undefined;
    try {
      await stand.prisma.$transaction(
        async (tx) => {
          // An uncommitted winner: the request reads no row under its key, inserts and waits on
          // the unique index until this transaction commits, then gets a unique violation.
          const [row] = await tx.$queryRaw<{ id: string; pid: number }[]>`
            INSERT INTO channels (workspace_id, type, dm_key, created_by_id)
            VALUES (${workspace.id}::uuid, 'DM', ${dmKey}, ${member.id}::uuid)
            RETURNING id, pg_backend_pid() AS pid
          `;
          winner = row!.id;
          await tx.channelMember.createMany({
            data: participants.map((userId) => ({
              channelId: row!.id,
              userId,
              role: ChannelRole.MEMBER,
            })),
          });
          opening = api(DEFAULT_AUTHOR_ID, directMessages, { body: { userId: member.id } });
          await waitFor(async () => {
            const [blocked] = await stand.prisma.$queryRaw<{ waiting: boolean }[]>`
              SELECT EXISTS (
                SELECT 1 FROM pg_stat_activity
                WHERE ${row!.pid}::int = ANY(pg_blocking_pids(pid))
              ) AS waiting
            `;
            expect(blocked?.waiting).toBe(true);
          });
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      const response = await opening!;
      expect(response.status).toBe(200);
      expect(OpenDirectMessageResponseSchema.parse(await response.json())).toEqual({
        channelId: winner,
      });
      expect(
        await stand.prisma.channel.count({ where: { workspaceId: workspace.id, type: 'DM' } }),
      ).toBe(1);
    } finally {
      await opening?.catch(() => {});
    }
  });

  it('keeps a DM out of project lists and refuses invites, rosters, removals and settings', async () => {
    const { member, wsMember } = await setupProject();
    const channelId = await openDirectMessage(member.id, DEFAULT_AUTHOR_ID);

    const listed = await api(member.id, LIST);
    expect(ListChannelsResponseSchema.parse(await listed.json()).map(({ id }) => id)).not.toContain(
      channelId,
    );
    for (const actor of [member.id, DEFAULT_AUTHOR_ID]) {
      const invite = await api(actor, `${byId(channelId)}/invites`, {
        body: { recipientId: wsMember.id },
      });
      expect(invite.status).toBe(404);
      expect((await api(actor, `${byId(channelId)}/members`)).status).toBe(404);
      const peerId = actor === member.id ? DEFAULT_AUTHOR_ID : member.id;
      expect(
        (await api(actor, `${byId(channelId)}/members/${peerId}`, { method: 'DELETE' })).status,
      ).toBe(404);
      for (const body of [{ name: 'Renamed' }, { description: 'x' }, { archived: true }]) {
        const update = await api(actor, byId(channelId), { method: 'PATCH', body });
        expect(update.status).toBe(403);
        expect(await update.json()).toMatchObject({ code: 'channel.update_forbidden' });
      }
    }

    expect(await stand.prisma.channelInvite.count({ where: { channelId } })).toBe(0);
    const channel = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: channelId },
      select: { name: true, description: true, archivedAt: true, members: true },
    });
    expect(channel).toMatchObject({ name: null, description: '', archivedAt: null });
    expect(channel.members).toHaveLength(2);
  });

  it('shows each participant the other name and hides the channel and feed from administrators outside the DM', async () => {
    const { member, wsMember, wsAdmin, outsider } = await setupProject();
    const channelId = await openDirectMessage(member.id, wsMember.id);
    for (const [actor, peerId, peerName] of [
      [member.id, wsMember.id, 'ws-member'],
      [wsMember.id, member.id, 'member'],
    ]) {
      const peer = { userId: peerId, name: peerName, active: true };
      const list = await api(actor!, directMessages);
      expect(list.status).toBe(200);
      expect(ListDirectMessagesResponseSchema.parse(await list.json())).toEqual([
        { channelId, peer, ...NOTHING_UNREAD },
      ]);
      const details = await api(actor!, byId(channelId));
      expect(details.status).toBe(200);
      expect(ChannelDetailsResponseSchema.parse(await details.json())).toMatchObject({
        type: ChannelType.DM,
        canManageChannel: false,
        directMessagePeer: peer,
      });
    }

    const messagePath = `/channels/${channelId}/messages`;
    const message = { clientMsgId: randomUUIDv7(), body: 'Hello' };
    expect((await api(member.id, messagePath, { body: message })).status).toBe(201);
    const feed = await api(wsMember.id, messagePath);
    expect(feed.status).toBe(200);
    expect(await feed.json()).toMatchObject({ messages: [{ body: 'Hello' }] });
    for (const admin of [DEFAULT_AUTHOR_ID, wsAdmin.id]) {
      const list = await api(admin, directMessages);
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual([]);
      expect((await api(admin, byId(channelId))).status).toBe(404);
      expect((await api(admin, messagePath)).status).toBe(404);
      expect((await api(admin, messagePath, { body: message })).status).toBe(404);
    }
    expect((await api(outsider.id, directMessages)).status).toBe(404);
    expect((await api(outsider.id, directMessages, { body: { userId: member.id } })).status).toBe(
      404,
    );
    expect((await api(member.id, directMessages, { body: { userId: outsider.id } })).status).toBe(
      404,
    );
    expect((await api(member.id, directMessages, { body: { userId: member.id } })).status).toBe(
      403,
    );
  });

  it('keeps history read-only when the peer leaves and restores the same DM after rejoining', async () => {
    const { workspace, member } = await setupProject();
    const channelId = await openDirectMessage(DEFAULT_AUTHOR_ID, member.id);
    const path = `/channels/${channelId}/messages`;
    const body = { clientMsgId: randomUUIDv7(), body: 'Before leaving' };
    expect((await api(DEFAULT_AUTHOR_ID, path, { body })).status).toBe(201);
    expect(
      (await api(DEFAULT_AUTHOR_ID, `/workspaces/team/members/${member.id}`, { method: 'DELETE' }))
        .status,
    ).toBe(204);

    const list = await api(DEFAULT_AUTHOR_ID, directMessages);
    expect(await list.json()).toMatchObject([{ channelId, peer: { active: false } }]);
    expect((await api(member.id, byId(channelId))).status).toBe(404);
    expect((await api(DEFAULT_AUTHOR_ID, path)).status).toBe(200);
    expect(
      (
        await api(DEFAULT_AUTHOR_ID, path, {
          body: { clientMsgId: randomUUIDv7(), body: 'After leaving' },
        })
      ).status,
    ).toBe(403);
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: member.id, role: WsRole.MEMBER },
    });
    await expect(openDirectMessage(member.id, DEFAULT_AUTHOR_ID)).resolves.toBe(channelId);
  });

  it('lets workspace removal lock the sender after the DM send starts waiting for the owner', async () => {
    const { workspace, member } = await setupProject();
    expect(DEFAULT_AUTHOR_ID < member.id).toBe(true);
    const channelId = await openDirectMessage(DEFAULT_AUTHOR_ID, member.id);

    let sending: Promise<Response> | undefined;
    try {
      await stand.prisma.$transaction(
        async (tx) => {
          // Pause the removal after it locks the first of the two workspace memberships.
          const [ownerLock] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid FROM workspace_members
            WHERE workspace_id = ${workspace.id}::uuid AND user_id = ${DEFAULT_AUTHOR_ID}::uuid
            FOR UPDATE
          `;
          sending = api(member.id, `/channels/${channelId}/messages`, {
            body: { clientMsgId: randomUUIDv7(), body: 'During removal' },
          });
          await waitFor(async () => {
            const [row] = await stand.prisma.$queryRaw<{ waiting: boolean }[]>`
              SELECT EXISTS (
                SELECT 1 FROM pg_stat_activity
                WHERE ${ownerLock!.pid}::int = ANY(pg_blocking_pids(pid))
              ) AS waiting
            `;
            expect(row?.waiting).toBe(true);
          });

          // A send that locks its author's membership first makes this fail immediately.
          await tx.$queryRaw`
            SELECT role FROM workspace_members
            WHERE workspace_id = ${workspace.id}::uuid AND user_id = ${member.id}::uuid
            FOR UPDATE NOWAIT
          `;
          await tx.workspaceMember.delete({
            where: { workspaceId_userId: { workspaceId: workspace.id, userId: member.id } },
          });
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      expect((await sending)?.status).toBe(403);
      expect(await stand.prisma.message.count({ where: { channelId } })).toBe(0);
      expect((await api(member.id, byId(channelId))).status).toBe(404);
    } finally {
      await sending?.catch(() => {});
    }
  });
});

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
    expect(
      await stand.prisma.channelMember.findMany({
        where: { channelId: channel.id },
        select: { channelId: true, userId: true, role: true },
      }),
    ).toEqual([{ channelId: channel.id, userId: member.id, role: ChannelRole.ADMIN }]);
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

describe('GET /api/workspaces/:slug/channels/:channelId/invites', () => {
  it('lists only pending invites with recipient names and expiration dates', async () => {
    const { workspace, project, member, wsMember } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID, { name: 'Private', type: 'PRIVATE' });
    const path = `${byId(channel.id)}/invites`;
    const empty = await api(DEFAULT_AUTHOR_ID, path);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual([]);

    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: wsMember.id, role: ProjectRole.MEMBER },
    });
    const created = await api(DEFAULT_AUTHOR_ID, path, { body: { recipientId: member.id } });
    expect(created.status).toBe(201);
    const invite = ChannelInviteResponseSchema.parse(await created.json());
    await stand.prisma.channelInvite.create({
      data: {
        channelId: channel.id,
        recipientId: wsMember.id,
        createdById: DEFAULT_AUTHOR_ID,
        expiresAt: new Date(0),
      },
    });

    const listed = await api(DEFAULT_AUTHOR_ID, `${byId(channel.id, workspace.slug)}/invites`);
    expect(listed.status).toBe(200);
    expect(ListChannelInvitesResponseSchema.parse(await listed.json())).toEqual([
      { ...invite, recipientName: 'member' },
    ]);

    expect((await api(member.id, `${path}/${invite.id}/accept`, { method: 'POST' })).status).toBe(
      200,
    );
    const afterAccept = await api(DEFAULT_AUTHOR_ID, path);
    expect(afterAccept.status).toBe(200);
    expect(await afterAccept.json()).toEqual([]);
  });

  it('denies regular members and hides the channel from outsiders', async () => {
    const { member, wsAdmin, outsider } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID, { name: 'Private', type: 'PRIVATE' });
    const path = `${byId(channel.id)}/invites`;
    expect((await api(member.id, path)).status).toBe(404);
    expect((await api(wsAdmin.id, path)).status).toBe(404);
    expect((await api(outsider.id, path)).status).toBe(404);
    expect((await api(DEFAULT_AUTHOR_ID, `${byId(channel.id, 'other-team')}/invites`)).status).toBe(
      404,
    );

    await stand.prisma.channelMember.create({
      data: { channelId: channel.id, userId: member.id, role: ChannelRole.MEMBER },
    });
    expect((await api(member.id, path)).status).toBe(403);
  });
});

describe('DELETE /api/workspaces/:slug/channels/:channelId/invites/:inviteId', () => {
  it('lets a channel admin revoke another admin’s invitation and invalidates the old link', async () => {
    const { member, wsMember, wsAdmin, outsider, project, workspace } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID, { name: 'Private', type: 'PRIVATE' });
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: wsMember.id, role: ProjectRole.MEMBER },
    });
    await stand.prisma.channelMember.createMany({
      data: [
        { channelId: channel.id, userId: member.id, role: ChannelRole.ADMIN },
        { channelId: channel.id, userId: wsMember.id, role: ChannelRole.MEMBER },
      ],
    });
    const recipient = await createUser('invite-recipient');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: recipient.id, role: WsRole.MEMBER },
    });
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: recipient.id, role: ProjectRole.MEMBER },
    });
    const listPath = `${byId(channel.id)}/invites`;
    const created = await api(member.id, listPath, { body: { recipientId: recipient.id } });
    expect(created.status).toBe(201);
    const { id } = ChannelInviteResponseSchema.parse(await created.json());
    const path = `${listPath}/${id}`;
    const revoke = (userId: string | null) => api(userId, path, { method: 'DELETE' });

    expect((await revoke(null)).status).toBe(401);
    expect((await revoke(wsMember.id)).status).toBe(403);
    for (const user of [recipient, wsAdmin, outsider]) {
      expect((await revoke(user.id)).status).toBe(404);
    }
    expect((await revoke(DEFAULT_AUTHOR_ID)).status).toBe(204);
    expect((await revoke(DEFAULT_AUTHOR_ID)).status).toBe(404);

    const accept = await api(recipient.id, `${path}/accept`, { method: 'POST' });
    expect(accept.status).toBe(404);
    expect(await accept.json()).toMatchObject({ code: 'invite.not_found' });
    const listed = await api(DEFAULT_AUTHOR_ID, listPath);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([]);
    expect((await api(recipient.id, byId(channel.id))).status).toBe(404);
  });

  it(
    'makes a revocation that arrives during an acceptance wait for it and find no invitation',
    async () => {
      const { member, channel, invite } = await setupInvite();
      const listPath = `${byId(channel.id)}/invites`;
      const path = `${listPath}/${invite.id}`;

      let accepting: Promise<Response> | undefined;
      let revoking: Promise<Response> | undefined;
      try {
        await stand.prisma.$transaction(
          async (tx) => {
            // Pause the acceptance after it has locked the channel and read the invitation: it
            // waits here to share-lock the recipient's user row. NO KEY UPDATE still lets the test
            // client insert the recipient's session (a foreign key takes only KEY SHARE).
            const [holder] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid FROM users WHERE id = ${member.id}::uuid
            FOR NO KEY UPDATE
          `;
            const waitingOn = async (pids: number[]) => {
              const [row] = await stand.prisma.$queryRaw<{ pid: number | null }[]>`
              SELECT max(pid) AS pid FROM pg_stat_activity
              WHERE pg_blocking_pids(pid) && ${pids}::int[] AND NOT (pid = ANY(${pids}::int[]))
            `;
              return row?.pid ?? null;
            };
            accepting = api(member.id, `${path}/accept`, { method: 'POST' });
            let acceptPid: number | null = null;
            await waitFor(async () => {
              acceptPid = await waitingOn([holder!.pid]);
              expect(acceptPid).not.toBeNull();
            });

            // The revocation must queue behind the acceptance's channel lock. One that reads and
            // deletes the invitation without it settles here instead, and the check below fails.
            let revokeSettled = false;
            revoking = api(DEFAULT_AUTHOR_ID, path, { method: 'DELETE' });
            void revoking.then(
              () => (revokeSettled = true),
              () => (revokeSettled = true),
            );
            await waitFor(async () => {
              const revokePid = await waitingOn([acceptPid!]);
              expect(revokeSettled || revokePid !== null).toBe(true);
            });
            expect(revokeSettled).toBe(false);
          },
          { timeout: LOCK_HOLD_TIMEOUT_MS },
        );

        expect((await accepting!).status).toBe(200);
        const revoked = await revoking!;
        expect(revoked.status).toBe(404);
        expect(await revoked.json()).toMatchObject({ code: 'invite.not_found' });
        expect(await stand.prisma.channelInvite.count({ where: { id: invite.id } })).toBe(0);
        expect((await api(member.id, byId(channel.id))).status).toBe(200);
      } finally {
        await accepting?.catch(() => {});
        await revoking?.catch(() => {});
      }
    },
    caseTimeout(2),
  );

  it('does not reach an invitation through another channel or workspace', async () => {
    const { member, channel, invite } = await setupInvite();
    const other = await createChannel(DEFAULT_AUTHOR_ID, { name: 'Other', type: 'PRIVATE' });
    await stand.prisma.channelMember.create({
      data: { channelId: other.id, userId: member.id, role: ChannelRole.ADMIN },
    });
    await stand.prisma.workspace.create({
      data: {
        name: 'Other team',
        slug: 'other-team',
        members: { create: [{ userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER }] },
      },
    });

    // `member` administers `other`, but the invitation belongs to `channel`.
    const viaOther = await api(member.id, `${byId(other.id)}/invites/${invite.id}`, {
      method: 'DELETE',
    });
    expect(viaOther.status).toBe(404);
    expect(await viaOther.json()).toMatchObject({ code: 'invite.not_found' });
    expect(await (await api(member.id, `${byId(other.id)}/invites`)).json()).toEqual([]);
    expect(
      (
        await api(DEFAULT_AUTHOR_ID, `${byId(channel.id, 'other-team')}/invites/${invite.id}`, {
          method: 'DELETE',
        })
      ).status,
    ).toBe(404);
    expect(await stand.prisma.channelInvite.count({ where: { id: invite.id } })).toBe(1);
  });

  it('answers 404 for an expired invitation and for a DM, and keeps the expired row', async () => {
    const { member, wsMember, channel, invite } = await setupInvite();
    await stand.prisma.channelInvite.update({
      where: { id: invite.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await api(DEFAULT_AUTHOR_ID, `${byId(channel.id)}/invites/${invite.id}`, {
      method: 'DELETE',
    });
    expect(expired.status).toBe(404);
    expect(await expired.json()).toMatchObject({ code: 'invite.not_found' });
    expect(await stand.prisma.channelInvite.count({ where: { id: invite.id } })).toBe(1);

    const dm = await openDirectMessage(member.id, wsMember.id);
    for (const actor of [member.id, wsMember.id]) {
      expect((await api(actor, `${byId(dm)}/invites`)).status).toBe(404);
      expect(
        (await api(actor, `${byId(dm)}/invites/${invite.id}`, { method: 'DELETE' })).status,
      ).toBe(404);
    }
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
  const { member, project, wsMember } = await setupProject();
  const channel = await createChannel(DEFAULT_AUTHOR_ID, { name: 'Private', type: 'PRIVATE' });
  const response = await api(DEFAULT_AUTHOR_ID, `${byId(channel.id)}/invites`, {
    body: { recipientId: member.id },
  });
  expect(response.status).toBe(201);
  const invite = ChannelInviteResponseSchema.parse(await response.json());
  const path = `${byId(channel.id)}/invites/${invite.id}/accept`;
  return { member, wsMember, project, channel, invite, path };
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
    expect(ListChannelsResponseSchema.parse(await listed.json())).toEqual([
      { ...channel, ...NOTHING_UNREAD },
    ]);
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

describe('PATCH /api/workspaces/:slug/channels/:channelId/members/:userId', () => {
  const patchRole = (channelId: string, actorId: string, targetId: string, role: ChannelRole) =>
    api(actorId, `${byId(channelId)}/members/${targetId}`, {
      method: 'PATCH',
      body: { role },
    });

  it('lets a private channel admin promote and demote, but refuses to demote the last admin', async () => {
    const { member, channel, path } = await setupInvite();
    expect((await api(member.id, path, { body: {} })).status).toBe(200);

    expect(
      (await patchRole(channel.id, DEFAULT_AUTHOR_ID, member.id, ChannelRole.ADMIN)).status,
    ).toBe(204);
    expect(
      (await patchRole(channel.id, member.id, DEFAULT_AUTHOR_ID, ChannelRole.MEMBER)).status,
    ).toBe(204);

    const lastAdmin = await patchRole(channel.id, member.id, member.id, ChannelRole.MEMBER);
    expect(lastAdmin.status).toBe(409);
    expect(await lastAdmin.json()).toMatchObject({ code: 'channel.last_admin' });
    expect(
      await stand.prisma.channelMember.findMany({
        where: { channelId: channel.id, role: ChannelRole.ADMIN },
        select: { userId: true },
      }),
    ).toEqual([{ userId: member.id }]);
  });

  it(
    'makes a second admin demoting themselves wait for the first and keep the last admin',
    async () => {
      const { member, channel, path } = await setupInvite();
      expect((await api(member.id, path, { body: {} })).status).toBe(200);
      expect(
        (await patchRole(channel.id, DEFAULT_AUTHOR_ID, member.id, ChannelRole.ADMIN)).status,
      ).toBe(204);

      let first: Promise<Response> | undefined;
      let second: Promise<Response> | undefined;
      try {
        await stand.prisma.$transaction(
          async (tx) => {
            // Pause the first demotion after it has locked the channel: it waits here to share-lock
            // its actor's user row. NO KEY UPDATE still lets the test client insert the actor's
            // session (a foreign key takes only KEY SHARE).
            const [holder] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid FROM users WHERE id = ${DEFAULT_AUTHOR_ID}::uuid
            FOR NO KEY UPDATE
          `;
            const waitingOn = async (pids: number[]) => {
              const [row] = await stand.prisma.$queryRaw<{ pid: number | null }[]>`
              SELECT max(pid) AS pid FROM pg_stat_activity
              WHERE pg_blocking_pids(pid) && ${pids}::int[] AND NOT (pid = ANY(${pids}::int[]))
            `;
              return row?.pid ?? null;
            };
            first = patchRole(channel.id, DEFAULT_AUTHOR_ID, DEFAULT_AUTHOR_ID, ChannelRole.MEMBER);
            let firstPid: number | null = null;
            await waitFor(async () => {
              firstPid = await waitingOn([holder!.pid]);
              expect(firstPid).not.toBeNull();
            });

            // The second demotion must queue behind the first one's channel lock. One that reads the
            // other admin without it waits on this transaction instead, and the check below fails.
            let secondSettled = false;
            second = patchRole(channel.id, member.id, member.id, ChannelRole.MEMBER);
            void second.then(
              () => (secondSettled = true),
              () => (secondSettled = true),
            );
            await waitFor(async () => {
              const secondPid = await waitingOn([firstPid!]);
              expect(secondSettled || secondPid !== null).toBe(true);
            });
            expect(secondSettled).toBe(false);
          },
          { timeout: LOCK_HOLD_TIMEOUT_MS },
        );

        expect((await first!).status).toBe(204);
        const refused = await second!;
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ code: 'channel.last_admin' });
        expect(
          await stand.prisma.channelMember.findMany({
            where: { channelId: channel.id, role: ChannelRole.ADMIN },
            select: { userId: true },
          }),
        ).toEqual([{ userId: member.id }]);
      } finally {
        await first?.catch(() => {});
        await second?.catch(() => {});
      }
    },
    caseTimeout(2),
  );

  it('tells only the user whose role changed, after the commit', async () => {
    const { member, channel, path } = await setupInvite();
    expect((await api(member.id, path, { body: {} })).status).toBe(200);
    const publish = vi.spyOn(stand.apps[0]!.get(RealtimeService), 'publish');
    try {
      // Upper case on purpose: UUIDs are case-insensitive, the event's ids are not.
      expect(
        (
          await patchRole(
            channel.id.toUpperCase(),
            DEFAULT_AUTHOR_ID,
            member.id.toUpperCase(),
            ChannelRole.ADMIN,
          )
        ).status,
      ).toBe(204);
      expect(publish.mock.calls).toEqual([
        [`user:${member.id}`, 'channel:changed', { workspaceSlug: 'team', channelId: channel.id }],
      ]);

      // The author steps down: only the author's own tabs hear of it.
      publish.mockClear();
      expect(
        (await patchRole(channel.id, member.id, DEFAULT_AUTHOR_ID, ChannelRole.MEMBER)).status,
      ).toBe(204);
      expect(publish.mock.calls).toEqual([
        [
          `user:${DEFAULT_AUTHOR_ID}`,
          'channel:changed',
          { workspaceSlug: 'team', channelId: channel.id },
        ],
      ]);

      // Unchanged, refused and forbidden requests change nobody's role and say nothing.
      publish.mockClear();
      expect((await patchRole(channel.id, member.id, member.id, ChannelRole.ADMIN)).status).toBe(
        204,
      );
      expect((await patchRole(channel.id, member.id, member.id, ChannelRole.MEMBER)).status).toBe(
        409,
      );
      expect(
        (await patchRole(channel.id, DEFAULT_AUTHOR_ID, member.id, ChannelRole.MEMBER)).status,
      ).toBe(403);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      publish.mockRestore();
    }
  });

  it('does not reach a member through another channel or workspace', async () => {
    const { member, channel, path } = await setupInvite();
    expect((await api(member.id, path, { body: {} })).status).toBe(200);
    const other = await createChannel(DEFAULT_AUTHOR_ID, { name: 'Other', type: 'PRIVATE' });
    const stranger = await createUser('Stranger');

    // `member` belongs to `channel`, not to `other`, which the caller administers.
    const viaOther = await patchRole(other.id, DEFAULT_AUTHOR_ID, member.id, ChannelRole.ADMIN);
    expect(viaOther.status).toBe(404);
    expect(await viaOther.json()).toMatchObject({ code: 'channel.member_not_found' });
    // A user outside the workspace, and an unknown id, are no member either.
    for (const id of [stranger.id, randomUUIDv7()]) {
      const missing = await patchRole(channel.id, DEFAULT_AUTHOR_ID, id, ChannelRole.ADMIN);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ code: 'channel.member_not_found' });
    }
    // The channel under another workspace's slug is not found at all.
    await stand.prisma.workspace.create({
      data: {
        name: 'Other team',
        slug: 'other-team',
        members: { create: [{ userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER }] },
      },
    });
    const viaSlug = await api(
      DEFAULT_AUTHOR_ID,
      `/workspaces/other-team/channels/${channel.id}/members/${member.id}`,
      { method: 'PATCH', body: { role: ChannelRole.ADMIN } },
    );
    expect(viaSlug.status).toBe(404);
    expect(await viaSlug.json()).toMatchObject({ code: 'channel.not_found' });

    expect(
      await stand.prisma.channelMember.findMany({
        where: { role: ChannelRole.ADMIN, userId: { not: DEFAULT_AUTHOR_ID } },
      }),
    ).toEqual([]);
  });

  it('hides a private channel from a workspace owner outside it and refuses an archived one', async () => {
    const { member, channel, path } = await setupInvite();
    expect((await api(member.id, path, { body: {} })).status).toBe(200);
    // `member` becomes the workspace OWNER, but stays a plain member of the private channel.
    const workspace = await stand.prisma.workspace.findFirstOrThrow({ where: { slug: 'team' } });
    await stand.prisma.workspaceMember.updateMany({
      where: { workspaceId: workspace.id, userId: member.id },
      data: { role: WsRole.OWNER },
    });
    await stand.prisma.channelMember.delete({
      where: { channelId_userId: { channelId: channel.id, userId: member.id } },
    });
    const outside = await patchRole(channel.id, member.id, DEFAULT_AUTHOR_ID, ChannelRole.MEMBER);
    expect(outside.status).toBe(404);
    expect(await outside.json()).toMatchObject({ code: 'channel.not_found' });

    await stand.prisma.channelMember.create({
      data: { channelId: channel.id, userId: member.id, role: ChannelRole.MEMBER },
    });
    await stand.prisma.channel.update({
      where: { id: channel.id },
      data: { archivedAt: new Date() },
    });
    const archived = await patchRole(channel.id, DEFAULT_AUTHOR_ID, member.id, ChannelRole.ADMIN);
    expect(archived.status).toBe(403);
    expect(await archived.json()).toMatchObject({ code: 'channel.member_role_change_forbidden' });
  });

  it('denies a project admin who is only a member of the private channel', async () => {
    const { member, channel, path, project } = await setupInvite();
    expect((await api(member.id, path, { body: {} })).status).toBe(200);
    await stand.prisma.projectMember.updateMany({
      where: { projectId: project.id, userId: member.id },
      data: { role: ProjectRole.ADMIN },
    });

    const denied = await patchRole(channel.id, member.id, member.id, ChannelRole.ADMIN);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: 'channel.member_role_change_forbidden' });
  });

  it('lets a public channel project admin promote a project member without a channel row', async () => {
    const { member, project, wsMember } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID);
    await stand.prisma.projectMember.updateMany({
      where: { projectId: project.id, userId: member.id },
      data: { role: ProjectRole.ADMIN },
    });

    expect((await patchRole(channel.id, member.id, wsMember.id, ChannelRole.ADMIN)).status).toBe(
      404,
    );
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: wsMember.id, role: ProjectRole.MEMBER },
    });

    const roster = `${byId(channel.id)}/members`;
    const before = await api(wsMember.id, roster);
    expect(before.status).toBe(200);
    const beforeRoster = ChannelMembersResponseSchema.parse(await before.json());
    expect(beforeRoster.canInvite).toBe(false);
    expect(beforeRoster.members.find(({ userId }) => userId === wsMember.id)).toMatchObject({
      role: 'MEMBER',
      canRemove: false,
    });

    expect((await patchRole(channel.id, member.id, wsMember.id, ChannelRole.ADMIN)).status).toBe(
      204,
    );
    const promoted = await stand.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId: channel.id, userId: wsMember.id } },
    });
    expect(promoted?.role).toBe(ChannelRole.ADMIN);
    const after = await api(wsMember.id, roster);
    expect(after.status).toBe(200);
    const afterRoster = ChannelMembersResponseSchema.parse(await after.json());
    expect(afterRoster.members.find(({ userId }) => userId === wsMember.id)).toMatchObject({
      role: 'ADMIN',
      canRemove: false,
    });
  });
});

describe('POST /api/workspaces/:slug/channels/:channelId/leave', () => {
  it('lets a private channel member leave and immediately revokes their HTTP access', async () => {
    const { member, channel, path } = await setupInvite();
    expect((await api(member.id, path, { body: {} })).status).toBe(200);
    expect((await api(member.id, byId(channel.id))).status).toBe(200);

    const leave = () => api(member.id, `${byId(channel.id)}/leave`, { method: 'POST' });
    expect((await leave()).status).toBe(204);

    const listed = await api(member.id, LIST);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([]);
    expect((await api(member.id, byId(channel.id))).status).toBe(404);
    expect((await api(DEFAULT_AUTHOR_ID, byId(channel.id))).status).toBe(200);

    const retry = await leave();
    expect(retry.status).toBe(404);
    expect(await retry.json()).toMatchObject({ code: 'channel.not_found' });
  });

  it('promotes the earliest remaining member when the last admin leaves', async () => {
    const { member, project, wsMember } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID, { name: 'Private', type: 'PRIVATE' });
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: wsMember.id, role: ProjectRole.MEMBER },
    });
    await stand.prisma.channelMember.createMany({
      data: [
        {
          channelId: channel.id,
          userId: member.id,
          role: ChannelRole.MEMBER,
          createdAt: new Date(2_000),
        },
        {
          channelId: channel.id,
          userId: wsMember.id,
          role: ChannelRole.MEMBER,
          createdAt: new Date(1_000),
        },
      ],
    });

    const response = await api(DEFAULT_AUTHOR_ID, `${byId(channel.id)}/leave`, { method: 'POST' });
    expect(response.status).toBe(204);

    expect(
      await stand.prisma.channelMember.findMany({
        where: { channelId: channel.id },
        select: { userId: true, role: true },
        orderBy: { createdAt: 'asc' },
      }),
    ).toEqual([
      { userId: wsMember.id, role: ChannelRole.ADMIN },
      { userId: member.id, role: ChannelRole.MEMBER },
    ]);
    const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(stored.archivedAt).toBeNull();
  });

  it('archives the channel and clears pending invites when its only member leaves', async () => {
    const { channel } = await setupInvite();
    expect(await stand.prisma.channelInvite.count({ where: { channelId: channel.id } })).toBe(1);

    const response = await api(DEFAULT_AUTHOR_ID, `${byId(channel.id)}/leave`, { method: 'POST' });
    expect(response.status).toBe(204);

    const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(stored.archivedAt).not.toBeNull();
    expect(await stand.prisma.channelMember.count({ where: { channelId: channel.id } })).toBe(0);
    expect(await stand.prisma.channelInvite.count({ where: { channelId: channel.id } })).toBe(0);
  });

  it('does not hand the admin role to a member whose workspace removal is in progress', async () => {
    const { workspace, member, project, wsMember } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID, { name: 'Private', type: 'PRIVATE' });
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: wsMember.id, role: ProjectRole.MEMBER },
    });
    // `member` joined first and would be the successor; `wsMember` is next.
    await stand.prisma.channelMember.createMany({
      data: [
        {
          channelId: channel.id,
          userId: member.id,
          role: ChannelRole.MEMBER,
          createdAt: new Date(1_000),
        },
        {
          channelId: channel.id,
          userId: wsMember.id,
          role: ChannelRole.MEMBER,
          createdAt: new Date(2_000),
        },
      ],
    });

    let leaving: Promise<Response> | undefined;
    let settled = false;
    try {
      await stand.prisma.$transaction(
        async (tx) => {
          // A workspace removal of `member`, paused where WorkspaceRepository.removeMember has
          // deleted the parent memberships but not yet the channel membership.
          const [removal] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid FROM workspace_members
            WHERE workspace_id = ${workspace.id}::uuid AND user_id = ${member.id}::uuid
            FOR UPDATE
          `;
          await tx.projectMember.deleteMany({ where: { userId: member.id } });
          await tx.workspaceMember.delete({
            where: { workspaceId_userId: { workspaceId: workspace.id, userId: member.id } },
          });

          leaving = api(DEFAULT_AUTHOR_ID, `${byId(channel.id)}/leave`, { method: 'POST' });
          void leaving.finally(() => {
            settled = true;
          });
          await waitFor(async () => {
            const [row] = await stand.prisma.$queryRaw<{ waiting: boolean }[]>`
              SELECT EXISTS (
                SELECT 1 FROM pg_stat_activity
                WHERE ${removal!.pid}::int = ANY(pg_blocking_pids(pid))
              ) AS waiting
            `;
            expect(settled || row?.waiting).toBe(true);
          });
          // A hand-over that reads the parent memberships unlocked has already committed here.
          expect(settled).toBe(false);

          await tx.channelMember.deleteMany({ where: { userId: member.id } });
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      expect((await leaving)?.status).toBe(204);
      expect(
        await stand.prisma.channelMember.findMany({
          where: { channelId: channel.id },
          select: { userId: true, role: true },
        }),
      ).toEqual([{ userId: wsMember.id, role: ChannelRole.ADMIN }]);
    } finally {
      await leaving?.catch(() => {});
    }
  });

  it('leaves only a private project channel of this workspace that the caller is in', async () => {
    const { member, wsMember, channel, path } = await setupInvite();
    const outsider = await createUser('stranger');
    expect((await api(member.id, path, { body: {} })).status).toBe(200);
    const leave = (userId: string | null, channelId = channel.id, slug = 'team') =>
      api(userId, `${byId(channelId, slug)}/leave`, { method: 'POST' });

    expect((await leave(null)).status).toBe(401);
    for (const response of [
      await leave(outsider.id),
      await leave(wsMember.id),
      await leave(member.id, channel.id, 'other-team'),
      await leave(member.id, randomUUIDv7()),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'channel.not_found' });
    }
    expect(await stand.prisma.channelMember.count({ where: { channelId: channel.id } })).toBe(2);

    // PUBLIC membership is the project's and a DM is fixed at creation (ADR-0002 §6): neither
    // has a leave, and the endpoint answers for them as for a channel it does not know.
    const general = await createChannel(DEFAULT_AUTHOR_ID);
    const dm = await openDirectMessage(DEFAULT_AUTHOR_ID, member.id);
    for (const channelId of [general.id, dm]) {
      const response = await leave(member.id, channelId);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'channel.not_found' });
      expect((await api(member.id, byId(channelId))).status).toBe(200);
    }
  });

  it('keeps the roles when another active admin stays', async () => {
    const { member, project, wsMember } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID, { name: 'Private', type: 'PRIVATE' });
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: wsMember.id, role: ProjectRole.MEMBER },
    });
    await stand.prisma.channelMember.createMany({
      data: [
        {
          channelId: channel.id,
          userId: wsMember.id,
          role: ChannelRole.MEMBER,
          createdAt: new Date(1_000),
        },
        {
          channelId: channel.id,
          userId: member.id,
          role: ChannelRole.ADMIN,
          createdAt: new Date(2_000),
        },
      ],
    });

    const response = await api(DEFAULT_AUTHOR_ID, `${byId(channel.id)}/leave`, { method: 'POST' });
    expect(response.status).toBe(204);
    expect(
      await stand.prisma.channelMember.findMany({
        where: { channelId: channel.id },
        select: { userId: true, role: true },
        orderBy: { createdAt: 'asc' },
      }),
    ).toEqual([
      { userId: wsMember.id, role: ChannelRole.MEMBER },
      { userId: member.id, role: ChannelRole.ADMIN },
    ]);
  });

  it('leaves an archived channel, handing the last admin role on inside the archive', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID, { name: 'Private', type: 'PRIVATE' });
    await stand.prisma.channelMember.create({
      data: { channelId: channel.id, userId: member.id, role: ChannelRole.MEMBER },
    });
    const archive = await api(DEFAULT_AUTHOR_ID, byId(channel.id), {
      method: 'PATCH',
      body: { archived: true },
    });
    expect(archive.status).toBe(200);
    const { archivedAt } = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: channel.id },
    });
    const leave = (userId: string) => api(userId, `${byId(channel.id)}/leave`, { method: 'POST' });

    expect((await leave(DEFAULT_AUTHOR_ID)).status).toBe(204);
    expect(
      await stand.prisma.channelMember.findMany({
        where: { channelId: channel.id },
        select: { userId: true, role: true },
      }),
    ).toEqual([{ userId: member.id, role: ChannelRole.ADMIN }]);

    expect((await leave(member.id)).status).toBe(204);
    expect(await stand.prisma.channelMember.count({ where: { channelId: channel.id } })).toBe(0);
    const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(stored.archivedAt).toEqual(archivedAt);
  });

  it('lets a member who left come back only through a new invitation', async () => {
    const { member, channel, invite, path } = await setupInvite();
    expect((await api(member.id, path, { body: {} })).status).toBe(200);
    const left = await api(member.id, `${byId(channel.id)}/leave`, { method: 'POST' });
    expect(left.status).toBe(204);

    const reused = await api(member.id, path, { body: {} });
    expect(reused.status).toBe(404);
    expect(await reused.json()).toMatchObject({ code: 'invite.not_found' });
    expect((await api(member.id, byId(channel.id))).status).toBe(404);

    const created = await api(DEFAULT_AUTHOR_ID, `${byId(channel.id)}/invites`, {
      body: { recipientId: member.id },
    });
    expect(created.status).toBe(201);
    const next = ChannelInviteResponseSchema.parse(await created.json());
    expect(next.id).not.toBe(invite.id);
    const accepted = await api(member.id, `${byId(channel.id)}/invites/${next.id}/accept`, {
      body: {},
    });
    expect(accepted.status).toBe(200);
    expect((await api(member.id, byId(channel.id))).status).toBe(200);
    expect(
      await stand.prisma.channelMember.findUnique({
        where: { channelId_userId: { channelId: channel.id, userId: member.id } },
        select: { role: true },
      }),
    ).toEqual({ role: ChannelRole.MEMBER });
  });
});

describe('channel admin roles and leaving together (UL-463, UL-464)', () => {
  /**
   * A PRIVATE channel of the author (ADMIN) with `member` (joined first) and `wsMember` (joined
   * second) as plain members, both in the project.
   */
  async function setupThree() {
    const { member, project, wsMember } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID, { name: 'Private', type: 'PRIVATE' });
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: wsMember.id, role: ProjectRole.MEMBER },
    });
    await stand.prisma.channelMember.createMany({
      data: [
        {
          channelId: channel.id,
          userId: member.id,
          role: ChannelRole.MEMBER,
          createdAt: new Date(1_000),
        },
        {
          channelId: channel.id,
          userId: wsMember.id,
          role: ChannelRole.MEMBER,
          createdAt: new Date(2_000),
        },
      ],
    });
    return { member, wsMember, channel };
  }
  const patchRole = (channelId: string, actorId: string, targetId: string, role: ChannelRole) =>
    api(actorId, `${byId(channelId)}/members/${targetId}`, { method: 'PATCH', body: { role } });
  const leave = (channelId: string, userId: string) =>
    api(userId, `${byId(channelId)}/leave`, { method: 'POST' });
  const roles = (channelId: string) =>
    stand.prisma.channelMember.findMany({
      where: { channelId },
      select: { userId: true, role: true },
      orderBy: { createdAt: 'asc' },
    });

  it('lets a demoted admin and then a promoted last admin leave, handing the role on', async () => {
    const { member, wsMember, channel } = await setupThree();
    expect(
      (await patchRole(channel.id, DEFAULT_AUTHOR_ID, wsMember.id, ChannelRole.ADMIN)).status,
    ).toBe(204);
    expect(
      (await patchRole(channel.id, wsMember.id, DEFAULT_AUTHOR_ID, ChannelRole.MEMBER)).status,
    ).toBe(204);

    const publish = vi.spyOn(stand.apps[0]!.get(RealtimeService), 'publish');
    try {
      // The demoted author is a plain member now: leaving hands nothing over.
      expect((await leave(channel.id, DEFAULT_AUTHOR_ID)).status).toBe(204);
      expect(await roles(channel.id)).toEqual([
        { userId: member.id, role: ChannelRole.MEMBER },
        { userId: wsMember.id, role: ChannelRole.ADMIN },
      ]);
      expect(publish.mock.calls).toEqual([
        [`user:${DEFAULT_AUTHOR_ID}`, 'channel:removed', { channelIds: [channel.id] }],
      ]);

      // The promoted member is the last admin: their leave gives the role to the earliest member,
      // whose open tabs hear of it like after a promotion.
      publish.mockClear();
      expect((await leave(channel.id, wsMember.id)).status).toBe(204);
      expect(await roles(channel.id)).toEqual([{ userId: member.id, role: ChannelRole.ADMIN }]);
      expect(publish.mock.calls).toEqual([
        [`user:${wsMember.id}`, 'channel:removed', { channelIds: [channel.id] }],
        [`user:${member.id}`, 'channel:changed', { workspaceSlug: 'team', channelId: channel.id }],
      ]);
    } finally {
      publish.mockRestore();
    }

    // The new admin cannot demote themselves away, but can still leave: the channel is archived.
    const lastAdmin = await patchRole(channel.id, member.id, member.id, ChannelRole.MEMBER);
    expect(lastAdmin.status).toBe(409);
    expect(await lastAdmin.json()).toMatchObject({ code: 'channel.last_admin' });
    expect((await leave(channel.id, member.id)).status).toBe(204);
    expect(await roles(channel.id)).toEqual([]);
    const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(stored.archivedAt).not.toBeNull();
  });

  it.each([
    ['the leave first', ['leave', 'demote'] as const],
    ['the demotion first', ['demote', 'leave'] as const],
  ])(
    'serializes an admin leaving with the other admin demoting themselves, %s',
    async (_, order) => {
      const { member, wsMember, channel } = await setupThree();
      expect(
        (await patchRole(channel.id, DEFAULT_AUTHOR_ID, wsMember.id, ChannelRole.ADMIN)).status,
      ).toBe(204);
      const requests = {
        leave: () => leave(channel.id, DEFAULT_AUTHOR_ID),
        demote: () => patchRole(channel.id, wsMember.id, wsMember.id, ChannelRole.MEMBER),
      };

      const responses: Partial<Record<'leave' | 'demote', Promise<Response>>> = {};
      try {
        await stand.prisma.$transaction(
          async (tx) => {
            // Both transactions take the channel row first; holding it queues them in order.
            const [holder] = await tx.$queryRaw<{ pid: number }[]>`
              SELECT pg_backend_pid() AS pid FROM channels WHERE id = ${channel.id}::uuid
              FOR UPDATE
            `;
            const blocked = async () => {
              const [row] = await stand.prisma.$queryRaw<{ count: number }[]>`
                SELECT count(*)::int AS count FROM pg_stat_activity
                WHERE cardinality(pg_blocking_pids(pid)) > 0 AND pid <> ${holder!.pid}::int
              `;
              return row?.count ?? 0;
            };
            for (const [index, name] of order.entries()) {
              responses[name] = requests[name]();
              await waitFor(async () => {
                expect(await blocked()).toBe(index + 1);
              });
            }
          },
          { timeout: LOCK_HOLD_TIMEOUT_MS },
        );

        // Neither deadlocks, and the channel keeps exactly one admin either way.
        const left = await responses.leave!;
        const demoted = await responses.demote!;
        expect(left.status).toBe(204);
        if (order[0] === 'leave') {
          // wsMember is the last admin by the time their demotion runs.
          expect(demoted.status).toBe(409);
          expect(await demoted.json()).toMatchObject({ code: 'channel.last_admin' });
          expect(await roles(channel.id)).toEqual([
            { userId: member.id, role: ChannelRole.MEMBER },
            { userId: wsMember.id, role: ChannelRole.ADMIN },
          ]);
        } else {
          // The demotion committed while the author was still admin; their leave hands over.
          expect(demoted.status).toBe(204);
          expect(await roles(channel.id)).toEqual([
            { userId: member.id, role: ChannelRole.ADMIN },
            { userId: wsMember.id, role: ChannelRole.MEMBER },
          ]);
        }
      } finally {
        await responses.leave?.catch(() => {});
        await responses.demote?.catch(() => {});
      }
    },
  );
});

describe('private channel boundary on the channel endpoints (ADR-0002 §4)', () => {
  /**
   * A PRIVATE channel created by `member` (its only channel member and ADMIN), plus every admin
   * role that is in the project but not in the channel: the workspace OWNER (the seeded author),
   * a workspace ADMIN added to the project, and a project ADMIN. None of them may see it.
   */
  async function setupAdminsOutsideChannel() {
    const { workspace, project, member, wsAdmin } = await setupProject();
    const projectAdmin = await createUser('project-admin');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: projectAdmin.id, role: WsRole.MEMBER },
    });
    await stand.prisma.projectMember.createMany({
      data: [
        { projectId: project.id, userId: projectAdmin.id, role: ProjectRole.ADMIN },
        { projectId: project.id, userId: wsAdmin.id, role: ProjectRole.MEMBER },
      ],
    });
    const channel = await createChannel(member.id, { name: 'Private', type: 'PRIVATE' });
    return {
      member,
      channel,
      admins: [
        ['workspace OWNER', DEFAULT_AUTHOR_ID],
        ['workspace ADMIN', wsAdmin.id],
        ['project ADMIN', projectAdmin.id],
      ] as const,
    };
  }

  it('answers 404 to project and workspace admins who are not channel members', async () => {
    const { member, channel, admins } = await setupAdminsOutsideChannel();
    const invited = await api(member.id, `${byId(channel.id)}/invites`, {
      body: { recipientId: DEFAULT_AUTHOR_ID },
    });
    expect(invited.status).toBe(201);
    const invite = ChannelInviteResponseSchema.parse(await invited.json());

    for (const [label, userId] of admins) {
      const listed = await api(userId, LIST);
      expect(listed.status, label).toBe(200);
      expect(ListChannelsResponseSchema.parse(await listed.json()), label).toEqual([]);

      const requests = [
        api(userId, byId(channel.id)),
        api(userId, `${byId(channel.id)}/members`),
        api(userId, `${byId(channel.id)}/invites`, { body: { recipientId: member.id } }),
        api(userId, `${byId(channel.id)}/members/${member.id}`, { method: 'DELETE' }),
        api(userId, byId(channel.id), { method: 'PATCH', body: { name: 'Taken over' } }),
      ];
      for (const response of await Promise.all(requests)) {
        expect(response.status, `${label} ${response.url}`).toBe(404);
        expect(await response.json(), label).toMatchObject({ code: 'channel.not_found' });
      }
    }
    // Only the recipient may accept; the project ADMIN cannot take the owner's invitation.
    const [, , [, projectAdminId]] = admins;
    const accept = `${byId(channel.id)}/invites/${invite.id}/accept`;
    expect((await api(projectAdminId, accept, { body: {} })).status).toBe(404);

    expect(
      await stand.prisma.channelMember.findMany({
        where: { channelId: channel.id },
        select: { userId: true },
      }),
    ).toEqual([{ userId: member.id }]);
    expect((await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } })).name).toBe(
      'Private',
    );
  });

  it('answers 404 on the new endpoints under a foreign workspace slug', async () => {
    const { member, channel } = await setupAdminsOutsideChannel();
    // Both users belong to the other workspace too, so only the slug is wrong.
    await stand.prisma.workspace.create({
      data: {
        name: 'Other',
        slug: 'other',
        members: {
          create: [
            { userId: member.id, role: WsRole.OWNER },
            { userId: DEFAULT_AUTHOR_ID, role: WsRole.MEMBER },
          ],
        },
      },
    });
    const invited = await api(member.id, `${byId(channel.id)}/invites`, {
      body: { recipientId: DEFAULT_AUTHOR_ID },
    });
    expect(invited.status).toBe(201);
    const invite = ChannelInviteResponseSchema.parse(await invited.json());
    const foreign = byId(channel.id, 'other');

    const requests = [
      api(member.id, `${foreign}/members`),
      api(member.id, `${foreign}/invites`, { body: { recipientId: DEFAULT_AUTHOR_ID } }),
      api(member.id, `${foreign}/members/${DEFAULT_AUTHOR_ID}`, { method: 'DELETE' }),
      api(DEFAULT_AUTHOR_ID, `${foreign}/invites/${invite.id}/accept`, { body: {} }),
    ];
    for (const response of await Promise.all(requests)) {
      expect(response.status, response.url).toBe(404);
    }
    expect(await stand.prisma.channelMember.count({ where: { channelId: channel.id } })).toBe(1);
    expect(await stand.prisma.channelInvite.count({ where: { id: invite.id } })).toBe(1);
  });
});

it('does not restore private channel access after a removed workspace member rejoins', async () => {
  const { member, project, channel, path } = await setupInvite();
  expect((await api(member.id, path, { body: {} })).status).toBe(200);
  expect(
    (await api(DEFAULT_AUTHOR_ID, `/workspaces/team/members/${member.id}`, { method: 'DELETE' }))
      .status,
  ).toBe(204);

  const workspace = await stand.prisma.workspace.findUniqueOrThrow({ where: { slug: 'team' } });
  await stand.prisma.workspaceMember.create({
    data: { workspaceId: workspace.id, userId: member.id, role: WsRole.MEMBER },
  });
  await stand.prisma.projectMember.create({
    data: { projectId: project.id, userId: member.id, role: ProjectRole.MEMBER },
  });

  const listed = await api(member.id, LIST);
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual([]);
  expect((await api(member.id, byId(channel.id))).status).toBe(404);
});

describe('removing the last admin of a private channel from the workspace (ADR-0002 §6)', () => {
  const removeFromWorkspace = (userId: string) =>
    api(DEFAULT_AUTHOR_ID, `/workspaces/team/members/${userId}`, { method: 'DELETE' });

  it('hands ADMIN to the active member who joined first', async () => {
    const { member, project, wsMember, wsAdmin } = await setupProject();
    const channel = await createChannel(member.id, { name: 'Private', type: 'PRIVATE' });
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: wsMember.id, role: ProjectRole.MEMBER },
    });
    // wsAdmin joined first but is not in the project any more, so it is not an active member.
    await stand.prisma.channelMember.createMany({
      data: [
        {
          channelId: channel.id,
          userId: wsAdmin.id,
          role: ChannelRole.MEMBER,
          createdAt: new Date(1_000),
        },
        {
          channelId: channel.id,
          userId: wsMember.id,
          role: ChannelRole.MEMBER,
          createdAt: new Date(2_000),
        },
        {
          channelId: channel.id,
          userId: DEFAULT_AUTHOR_ID,
          role: ChannelRole.MEMBER,
          createdAt: new Date(3_000),
        },
      ],
    });

    // A second private channel of `member` where another admin stays: nothing is handed over.
    const shared = await createChannel(member.id, { name: 'Shared', type: 'PRIVATE' });
    await stand.prisma.channelMember.create({
      data: { channelId: shared.id, userId: DEFAULT_AUTHOR_ID, role: ChannelRole.ADMIN },
    });

    const publish = vi.spyOn(stand.apps[0]!.get(RealtimeService), 'publish');
    try {
      expect((await removeFromWorkspace(member.id)).status).toBe(204);
      // Only the new admin hears that the channel changed (their tabs refetch it), after the
      // commit, like a promotion through the roster.
      expect(publish.mock.calls.filter(([, event]) => event === 'channel:changed')).toEqual([
        [
          `user:${wsMember.id}`,
          'channel:changed',
          { workspaceSlug: 'team', channelId: channel.id },
        ],
      ]);
    } finally {
      publish.mockRestore();
    }

    expect(
      await stand.prisma.channelMember.findMany({
        where: { channelId: channel.id },
        select: { userId: true, role: true },
        orderBy: { createdAt: 'asc' },
      }),
    ).toEqual([
      { userId: wsAdmin.id, role: ChannelRole.MEMBER },
      { userId: wsMember.id, role: ChannelRole.ADMIN },
      { userId: DEFAULT_AUTHOR_ID, role: ChannelRole.MEMBER },
    ]);
    const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(stored.archivedAt).toBeNull();
    const roster = await api(wsMember.id, `${byId(channel.id)}/members`);
    expect(roster.status).toBe(200);
    expect(ChannelMembersResponseSchema.parse(await roster.json()).canInvite).toBe(true);
  });

  it('archives an active channel that has no active member left', async () => {
    const { member, project, wsMember } = await setupProject();
    const channel = await createChannel(member.id, { name: 'Private', type: 'PRIVATE' });
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: wsMember.id, role: ProjectRole.MEMBER },
    });
    const invited = await api(member.id, `${byId(channel.id)}/invites`, {
      body: { recipientId: wsMember.id },
    });
    expect(invited.status).toBe(201);

    expect((await removeFromWorkspace(member.id)).status).toBe(204);

    const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(stored.archivedAt).not.toBeNull();
    expect(await stand.prisma.channelMember.count({ where: { channelId: channel.id } })).toBe(0);
    expect(await stand.prisma.channelInvite.count({ where: { channelId: channel.id } })).toBe(0);
  });

  it('also hands over a channel its admin created while being removed', async () => {
    const { member, workspace, project } = await setupProject();
    // A transaction like createChannel: the creator's workspace membership share-locked, the
    // channel written, and the commit held back until the removal has read its first list.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let written!: () => void;
    const isWritten = new Promise<void>((resolve) => (written = resolve));
    const creating = stand.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`
          SELECT role FROM workspace_members
          WHERE workspace_id = ${workspace.id}::uuid AND user_id = ${member.id}::uuid
          FOR SHARE
        `;
        const channel = await tx.channel.create({
          data: {
            workspaceId: workspace.id,
            projectId: project.id,
            type: ChannelType.PRIVATE,
            name: 'Created meanwhile',
            createdById: member.id,
            members: { create: { userId: member.id, role: ChannelRole.ADMIN } },
          },
          select: { id: true },
        });
        written();
        await released;
        return channel;
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );
    await isWritten;

    const removal = removeFromWorkspace(member.id);
    // The removal has read its first channel list (the new row is not committed) and now waits
    // for the share lock on the membership.
    await waitFor(async () => {
      const [row] = await stand.prisma.$queryRaw<{ waiting: bigint }[]>`
          SELECT count(*) AS waiting FROM pg_locks WHERE NOT granted
        `;
      expect(row?.waiting).toBeGreaterThan(0n);
    });
    release();
    const channel = await creating;
    expect((await removal).status).toBe(204);

    const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(stored.archivedAt).not.toBeNull();
    expect(await stand.prisma.channelMember.count({ where: { channelId: channel.id } })).toBe(0);
  });

  it('keeps the other admin and touches nothing when an admin remains', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id, { name: 'Private', type: 'PRIVATE' });
    await stand.prisma.channelMember.create({
      data: { channelId: channel.id, userId: DEFAULT_AUTHOR_ID, role: ChannelRole.ADMIN },
    });

    expect((await removeFromWorkspace(member.id)).status).toBe(204);

    expect(
      await stand.prisma.channelMember.findMany({
        where: { channelId: channel.id },
        select: { userId: true, role: true },
      }),
    ).toEqual([{ userId: DEFAULT_AUTHOR_ID, role: ChannelRole.ADMIN }]);
    const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(stored.archivedAt).toBeNull();
  });
});

it('cancels pending invitations when a private channel is archived', async () => {
  const { member, channel, invite, path } = await setupInvite();
  const response = await api(DEFAULT_AUTHOR_ID, byId(channel.id), {
    method: 'PATCH',
    body: { archived: true },
  });
  expect(response.status).toBe(200);
  expect(await stand.prisma.channelInvite.count({ where: { id: invite.id } })).toBe(0);
  expect((await api(member.id, path, { body: {} })).status).toBe(404);
});

describe('PATCH /api/workspaces/:slug/channels/:channelId', () => {
  it('lets a channel admin rename and describe the channel', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id, { name: 'General' });

    const response = await api(member.id, byId(channel.id), {
      method: 'PATCH',
      body: { name: '  Updated  ', description: '  New description  ' },
    });
    expect(response.status).toBe(200);
    const updated = ChannelResponseSchema.parse(await response.json());
    expect(updated).toMatchObject({ name: 'Updated', description: 'New description' });

    const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(stored).toMatchObject({ name: 'Updated', description: 'New description' });
  });

  it('lets workspace owner, project admin and channel admin manage a public channel', async () => {
    const { member, wsAdmin } = await setupProject();
    const projectAdminUser = await createUser('project-admin');
    const workspace = await stand.prisma.workspace.findUniqueOrThrow({ where: { slug: 'team' } });
    const project = await stand.prisma.project.findUniqueOrThrow({
      where: { workspaceId_key: { workspaceId: workspace.id, key: 'WEB' } },
    });
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: projectAdminUser.id, role: WsRole.MEMBER },
    });
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: projectAdminUser.id, role: ProjectRole.ADMIN },
    });
    const channel = await createChannel(member.id, { name: 'General' });

    expect(
      (
        await api(DEFAULT_AUTHOR_ID, byId(channel.id), {
          method: 'PATCH',
          body: { name: 'ByOwner' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(projectAdminUser.id, byId(channel.id), {
          method: 'PATCH',
          body: { name: 'ByProjectAdmin' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(member.id, byId(channel.id), {
          method: 'PATCH',
          body: { name: 'ByChannelAdmin' },
        })
      ).status,
    ).toBe(200);
    // A workspace admin without project membership cannot see the public channel at all.
    expect(
      (await api(wsAdmin.id, byId(channel.id), { method: 'PATCH', body: { name: 'ByWsAdmin' } }))
        .status,
    ).toBe(404);
  });

  it('answers 403 to a plain project member without admin roles', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID, { name: 'General' });

    const response = await api(member.id, byId(channel.id), {
      method: 'PATCH',
      body: { name: 'Hijacked' },
    });
    expect(response.status).toBe(403);
    const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(stored.name).toBe('General');
  });

  it('answers 404 to an outsider, a workspace-only member, or the wrong slug', async () => {
    const { member, wsMember, outsider } = await setupProject();
    const channel = await createChannel(member.id);

    expect(
      (await api(outsider.id, byId(channel.id), { method: 'PATCH', body: { name: 'X' } })).status,
    ).toBe(404);
    expect(
      (await api(wsMember.id, byId(channel.id), { method: 'PATCH', body: { name: 'X' } })).status,
    ).toBe(404);
    expect(
      (
        await api(member.id, byId(channel.id, 'other-team'), {
          method: 'PATCH',
          body: { name: 'X' },
        })
      ).status,
    ).toBe(404);
  });

  it('answers 400 for invalid or empty patches', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id);

    const invalid = [
      {},
      { archived: false },
      { name: '   ' },
      { name: 'x'.repeat(81) },
      { description: 'x'.repeat(1001) },
      { extra: true },
    ];
    for (const body of invalid) {
      const response = await api(member.id, byId(channel.id), { method: 'PATCH', body });
      expect(response.status).toBe(400);
      expect(ValidationErrorResponse.safeParse(await response.json()).success).toBe(true);
    }
  });

  it('answers 409 when the name collides case-insensitively, including with an archived channel', async () => {
    const { member } = await setupProject();
    const first = await createChannel(member.id, { name: 'General' });
    await createChannel(member.id, { name: 'Other' });

    const conflict = await api(member.id, byId(first.id), {
      method: 'PATCH',
      body: { name: '  other ' },
    });
    expect(conflict.status).toBe(409);
    expect(ChannelNameConflictResponseSchema.parse(await conflict.json()).issues[0]?.path).toBe(
      'name',
    );

    await stand.prisma.channel.update({
      where: { id: (await createChannel(member.id, { name: 'Archived' })).id },
      data: { archivedAt: new Date() },
    });
    const archivedConflict = await api(member.id, byId(first.id), {
      method: 'PATCH',
      body: { name: 'Archived' },
    });
    expect(archivedConflict.status).toBe(409);
  });

  it('archives the channel and freezes further management', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id, { name: 'General' });

    const archived = await api(member.id, byId(channel.id), {
      method: 'PATCH',
      body: { archived: true },
    });
    expect(archived.status).toBe(200);
    const archivedBody = ChannelResponseSchema.parse(await archived.json());
    expect(archivedBody.archivedAt).not.toBeNull();

    const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(stored.archivedAt).not.toBeNull();

    const listed = await api(member.id, LIST);
    expect(listed.status).toBe(200);
    expect(ListChannelsResponseSchema.parse(await listed.json())).toEqual([
      expect.objectContaining({ id: channel.id, archivedAt: archivedBody.archivedAt }),
    ]);

    const detail = ChannelDetailsResponseSchema.parse(
      await (await api(member.id, byId(channel.id))).json(),
    );
    expect(detail.canManageChannel).toBe(false);

    const rePatch = await api(member.id, byId(channel.id), {
      method: 'PATCH',
      body: { name: 'Renamed' },
    });
    expect(rePatch.status).toBe(403);
    expect((await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } })).name).toBe(
      'General',
    );
  });

  it('tells the channel readers about a rename and an archive, after the commit (UL-465)', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id, { name: 'General' });
    const patch = (channelId: string, body: unknown) =>
      api(member.id, byId(channelId), { method: 'PATCH', body });
    const publishToChannel = vi.spyOn(stand.apps[0]!.get(RealtimeService), 'publishToChannel');
    const updatedCalls = () =>
      publishToChannel.mock.calls.filter(([, event]) => event === 'channel:updated');
    try {
      // Upper case on purpose: UUIDs are case-insensitive, the event's ids are not.
      expect((await patch(channel.id.toUpperCase(), { name: 'Renamed' })).status).toBe(200);
      expect(updatedCalls()).toEqual([
        [channel.id, 'channel:updated', { workspaceSlug: 'team', channelId: channel.id }],
      ]);

      publishToChannel.mockClear();
      expect((await patch(channel.id, { archived: true })).status).toBe(200);
      expect(updatedCalls()).toEqual([
        [channel.id, 'channel:updated', { workspaceSlug: 'team', channelId: channel.id }],
      ]);

      // A patch that commits nothing tells nobody: the channel is already archived (403), the
      // body is empty (400), the channel does not exist (404) and the name is taken (409).
      publishToChannel.mockClear();
      expect((await patch(channel.id, { name: 'X' })).status).toBe(403);
      expect((await patch(channel.id, {})).status).toBe(400);
      expect((await patch(randomUUID(), { name: 'X' })).status).toBe(404);
      const other = await createChannel(member.id, { name: 'Other' });
      expect((await patch(other.id, { name: ' renamed ' })).status).toBe(409);
      expect(updatedCalls()).toEqual([]);
    } finally {
      publishToChannel.mockRestore();
    }
  });

  it('rejects a patch when the role is lost between the check and the write', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id, { name: 'General' });
    const storedChannel = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: channel.id },
    });
    const projectId = storedChannel.projectId;
    if (!projectId) throw new Error('Public channel must belong to a project');

    const app = stand.apps[0]!;
    const repository = app.get(ChannelsRepository);
    const originalUpdate = repository.updateChannel.bind(repository);
    let roleRemoved = false;
    const spy = vi.spyOn(repository, 'updateChannel').mockImplementation(async (...args) => {
      if (!roleRemoved) {
        roleRemoved = true;
        // The service has already passed assertCanRead and can(channel.manage); now, before the
        // repository re-reads the membership under its transaction lock, remove it. This models
        // the race the row-lock re-check is meant to catch.
        await stand.prisma.projectMember.deleteMany({
          where: { projectId, userId: member.id },
        });
      }
      return originalUpdate(...args);
    });

    try {
      const response = await api(member.id, byId(channel.id), {
        method: 'PATCH',
        body: { name: 'Renamed' },
      });
      expect(response.status).toBe(403);
      expect(roleRemoved).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('turns a concurrent name collision into a 409 instead of a 500', async () => {
    const { member } = await setupProject();
    const projectAdminUser = await createUser('project-admin-race');
    const workspace = await stand.prisma.workspace.findUniqueOrThrow({ where: { slug: 'team' } });
    const project = await stand.prisma.project.findUniqueOrThrow({
      where: { workspaceId_key: { workspaceId: workspace.id, key: 'WEB' } },
    });
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: projectAdminUser.id, role: WsRole.MEMBER },
    });
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: projectAdminUser.id, role: ProjectRole.ADMIN },
    });

    const first = await createChannel(member.id, { name: 'First' });
    const second = await createChannel(member.id, { name: 'Second' });

    const app = stand.apps[0]!;
    const prismaService = app.get(PrismaService);
    const originalQueryRaw = prismaService.$queryRaw.bind(prismaService);
    let preCheckCount = 0;
    let releaseBarrier = () => {};
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const queryRawSpy = vi
      .spyOn(prismaService, '$queryRaw')
      .mockImplementation((...args: Parameters<typeof prismaService.$queryRaw>) => {
        const [query] = args;
        const sql = Array.isArray(query)
          ? query.join('')
          : (query as { toString(): string }).toString();
        if (sql.includes('SELECT id FROM channels') && sql.includes('lower(name) = lower')) {
          preCheckCount += 1;
          if (preCheckCount === 2) releaseBarrier();
          return barrier.then(() => originalQueryRaw(...args)) as Prisma.PrismaPromise<unknown>;
        }
        return originalQueryRaw(...args);
      });

    try {
      // Both requests run the name pre-check, see it is free, and only then race to write.
      const [one, two] = await Promise.all([
        api(member.id, byId(first.id), { method: 'PATCH', body: { name: 'Collision' } }),
        api(projectAdminUser.id, byId(second.id), { method: 'PATCH', body: { name: 'Collision' } }),
      ]);

      expect([one.status, two.status].sort()).toEqual([200, 409]);
      const loser = one.status === 409 ? one : two;
      expect(ChannelNameConflictResponseSchema.parse(await loser.json()).issues[0]?.path).toBe(
        'name',
      );

      const rows = await stand.prisma.channel.findMany({
        where: { id: { in: [first.id, second.id] } },
      });
      const collisionRows = rows.filter((r) => r.name === 'Collision');
      expect(collisionRows).toHaveLength(1);
      const loserRow = rows.find((r) => r.id !== collisionRows[0]?.id);
      expect(loserRow?.name).not.toBe('Collision');
    } finally {
      queryRawSpy.mockRestore();
    }
  });

  it('rejects a patch when workspace membership is lost between the check and the write', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id, { name: 'General' });
    const workspace = await stand.prisma.workspace.findUniqueOrThrow({ where: { slug: 'team' } });

    const app = stand.apps[0]!;
    const repository = app.get(ChannelsRepository);
    const originalUpdate = repository.updateChannel.bind(repository);
    let membershipRemoved = false;
    const spy = vi.spyOn(repository, 'updateChannel').mockImplementation(async (...args) => {
      if (!membershipRemoved) {
        membershipRemoved = true;
        // The service has already passed assertCanRead and can(channel.manage); now, before the
        // repository re-reads the membership under its transaction lock, remove workspace membership.
        // Project membership and channel admin rights remain, but workspace membership is mandatory.
        await stand.prisma.workspaceMember.deleteMany({
          where: { workspaceId: workspace.id, userId: member.id },
        });
      }
      return originalUpdate(...args);
    });

    try {
      const response = await api(member.id, byId(channel.id), {
        method: 'PATCH',
        body: { name: 'Renamed' },
      });
      expect(response.status).toBe(403);
      expect(membershipRemoved).toBe(true);
    } finally {
      spy.mockRestore();
    }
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
      await stand.prisma.channelMember.findMany({
        where: { channelId: privateChannel.id },
        select: { channelId: true, userId: true, role: true },
      }),
    ).toEqual([
      { channelId: privateChannel.id, userId: DEFAULT_AUTHOR_ID, role: ChannelRole.ADMIN },
    ]);

    const projectMemberList = await api(member.id, LIST);
    expect(projectMemberList.status).toBe(200);
    expect(ListChannelsResponseSchema.parse(await projectMemberList.json())).toEqual([
      { ...publicChannel, ...NOTHING_UNREAD },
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
    expect(ListChannelsResponseSchema.parse(await listed.json())).toEqual([
      { ...channel, ...NOTHING_UNREAD },
    ]);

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

  it('forbids posts to an archived channel while keeping history readable', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id);
    const app = stand.apps[0]!;
    const url = `${await app.getUrl()}/api/channels/${channel.id}/messages`;
    const post = async (body: string) =>
      fetch(url, {
        method: 'POST',
        headers: {
          authorization: await authorization(app, member.id),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ clientMsgId: randomUUIDv7(), body }),
      });

    const first = await post('before archive');
    expect(first.status).toBe(201);

    const archived = await api(member.id, byId(channel.id), {
      method: 'PATCH',
      body: { archived: true },
    });
    expect(archived.status).toBe(200);
    expect(ChannelResponseSchema.parse(await archived.json()).archivedAt).not.toBeNull();

    const blocked = await post('after archive');
    expect(blocked.status).toBe(403);

    const history = await fetch(url, {
      headers: { authorization: await authorization(app, member.id) },
    });
    expect(history.status).toBe(200);
    const body = (await history.json()) as { messages: { body: string }[] };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.body).toBe('before archive');

    const stored = await stand.prisma.message.findMany({ where: { channelId: channel.id } });
    expect(stored).toHaveLength(1);
  });

  it('prevents a message when the channel is archived while the send transaction is in flight', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id, { name: 'General' });
    const app = stand.apps[0]!;
    const prismaService = app.get(PrismaService);
    const publish = vi.spyOn(app.get(RealtimeService), 'publish');

    const originalTransaction = prismaService.$transaction.bind(prismaService) as (
      fn: unknown,
      options?: unknown,
    ) => Promise<unknown>;
    let entered = false;
    let releaseGate = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const transactionSpy = vi
      .spyOn(prismaService, '$transaction')
      .mockImplementation(async (fn: unknown, options: unknown) => {
        if (!entered) {
          entered = true;
          await gate;
        }
        return originalTransaction(fn, options);
      });

    const postUrl = `${await app.getUrl()}/api/channels/${channel.id}/messages`;
    let postSettled = false;
    const postPromise = fetch(postUrl, {
      method: 'POST',
      headers: {
        authorization: await authorization(app, member.id),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ clientMsgId: randomUUIDv7(), body: 'racing' }),
    }).finally(() => {
      postSettled = true;
    });

    try {
      const start = Date.now();
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      while (!entered && !postSettled && Date.now() - start < 5000) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }

      const archived = await api(member.id, byId(channel.id), {
        method: 'PATCH',
        body: { archived: true },
      });
      expect(archived.status).toBe(200);

      releaseGate();
      const postResponse = await postPromise;
      expect(postResponse.status).toBe(403);

      const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
      expect(stored.lastSeq).toBe(0n);
      expect(await stand.prisma.message.count({ where: { channelId: channel.id } })).toBe(0);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      releaseGate();
      await postPromise.catch(() => {});
      publish.mockRestore();
      transactionSpy.mockRestore();
    }
  });
});

describe('creating a group again after a lost answer (UL-1038)', () => {
  const groups = '/workspaces/team/group-conversations';
  const countGroups = () => stand.prisma.channel.count({ where: { type: ChannelType.GROUP } });

  async function createdOnce() {
    const people = await setupProject();
    const { member, wsMember } = people;
    const input = { userIds: [member.id, wsMember.id], clientRequestId: randomUUID() };
    const create = async (change: object = {}, userId = DEFAULT_AUTHOR_ID, path = groups) => {
      const response = await api(userId, path, { body: { ...input, ...change } });
      return { status: response.status, body: await response.json() };
    };
    const first = await create();
    expect(first.status).toBe(201);
    const { channelId } = CreateGroupConversationResponseSchema.parse(first.body);
    return { ...people, input, create, channelId };
  }

  const refused = (channelId: string | null) => ({
    status: 409,
    body: expect.objectContaining({
      code: 'channel.client_request_id_reused',
      channelId,
    }) as unknown,
  });

  it('returns the first group and announces nothing, whatever the order and the letter case', async () => {
    const { create, input, channelId } = await createdOnce();
    const publish = vi.spyOn(stand.apps[0]!.get(RealtimeService), 'publishToChannel');
    try {
      expect(await create()).toEqual({ status: 201, body: { channelId } });
      const upper = {
        userIds: input.userIds.map((id) => id.toUpperCase()).reverse(),
        clientRequestId: input.clientRequestId.toUpperCase(),
      };
      expect(await create(upper)).toEqual({ status: 201, body: { channelId } });
      expect(publish).not.toHaveBeenCalled();
    } finally {
      publish.mockRestore();
    }
    expect(await countGroups()).toBe(1);
  });

  it('creates one group for simultaneous requests, answers all with it and announces it once', async () => {
    const { member, wsMember } = await setupProject();
    const publish = vi.spyOn(stand.apps[0]!.get(RealtimeService), 'publishToChannel');
    try {
      // Several rounds: which request finds the row and which breaks the unique index is a race.
      for (let round = 1; round <= 5; round += 1) {
        const body = { userIds: [member.id, wsMember.id], clientRequestId: randomUUID() };
        const answers = await Promise.all(
          Array.from({ length: 4 }, () => api(DEFAULT_AUTHOR_ID, groups, { body })),
        );
        expect(answers.map(({ status }) => status)).toEqual([201, 201, 201, 201]);
        const ids = await Promise.all(
          answers.map(
            async (answer) =>
              CreateGroupConversationResponseSchema.parse(await answer.json()).channelId,
          ),
        );
        expect(new Set(ids).size).toBe(1);
        expect(await countGroups()).toBe(round);
        expect(publish).toHaveBeenCalledTimes(round);
      }
    } finally {
      publish.mockRestore();
    }
  });

  it('waits for a copy that is being stored and returns its group', async () => {
    const { workspace, member, wsMember } = await setupProject();
    const body = { userIds: [member.id, wsMember.id], clientRequestId: randomUUID() };
    // The hash of the same request, as the api stores it.
    expect((await api(DEFAULT_AUTHOR_ID, groups, { body })).status).toBe(201);
    const { clientRequestHash } = await stand.prisma.channel.findFirstOrThrow({
      where: { type: ChannelType.GROUP },
    });
    await stand.prisma.channel.deleteMany({ where: { type: ChannelType.GROUP } });

    const countWaiting = async () => {
      const rows = await stand.prisma.$queryRaw<{ count: bigint }[]>`
        SELECT count(*) FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query ILIKE '%INSERT INTO%channels%'
      `;
      return Number(rows[0]?.count);
    };
    // The other copy has inserted and not committed: the lookup misses it, the index does not.
    const { id, answer } = await stand.prisma.$transaction(
      async (tx) => {
        const row = await tx.channel.create({
          data: {
            workspaceId: workspace.id,
            createdById: DEFAULT_AUTHOR_ID,
            type: ChannelType.GROUP,
            clientRequestId: body.clientRequestId,
            clientRequestHash,
            members: {
              create: [DEFAULT_AUTHOR_ID, ...body.userIds].map((userId) => ({
                userId,
                role: ChannelRole.MEMBER,
              })),
            },
          },
        });
        const pending = api(DEFAULT_AUTHOR_ID, groups, { body });
        await expect.poll(countWaiting, { timeout: 4_000 }).toBe(1);
        // Wrapped: a returned promise would be awaited before the commit it waits for.
        return { id: row.id, answer: { pending } };
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );
    const response = await answer.pending;
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ channelId: id });
    expect(await countGroups()).toBe(1);
  });

  it('refuses the key with other people, names the group and creates nothing', async () => {
    const { create, member, wsMember, wsAdmin, outsider, channelId } = await createdOnce();
    for (const userIds of [
      [member.id, wsAdmin.id],
      [member.id, wsMember.id, wsAdmin.id],
      // Also when the new choice could not be created at all.
      [member.id, outsider.id],
    ]) {
      expect(await create({ userIds })).toEqual(refused(channelId));
    }
    expect(await countGroups()).toBe(1);
  });

  it('returns the group as it is now after the others have left', async () => {
    const { create, member, wsMember, channelId } = await createdOnce();
    const left = await api(member.id, `${byId(channelId)}/leave`, { method: 'POST' });
    expect(left.status).toBe(204);
    expect(await create()).toEqual({ status: 201, body: { channelId } });

    const removed = await api(DEFAULT_AUTHOR_ID, `/workspaces/team/members/${wsMember.id}`, {
      method: 'DELETE',
    });
    expect(removed.status).toBe(204);
    expect(await create()).toEqual({ status: 201, body: { channelId } });
    // Nobody was put back.
    expect(await stand.prisma.channelMember.count({ where: { channelId } })).toBe(2);
    expect(await countGroups()).toBe(1);
  });

  it('refuses the key of a group its author has left, without naming it', async () => {
    const { create, member, wsAdmin, channelId } = await createdOnce();
    const left = await api(DEFAULT_AUTHOR_ID, `${byId(channelId)}/leave`, { method: 'POST' });
    expect(left.status).toBe(204);
    expect(await create()).toEqual(refused(null));
    expect(await create({ userIds: [member.id, wsAdmin.id] })).toEqual(refused(null));
    expect(await countGroups()).toBe(1);
  });

  it('gives nothing of it to an author outside the workspace, or from another one', async () => {
    const { workspace, create, channelId } = await createdOnce();
    await stand.prisma.workspace.create({
      data: {
        slug: 'other-team',
        name: 'Other team',
        members: { create: [{ userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER }] },
      },
    });
    const elsewhere = '/workspaces/other-team/group-conversations';
    expect(await create({}, DEFAULT_AUTHOR_ID, elsewhere)).toEqual(refused(null));

    await stand.prisma.workspaceMember.deleteMany({
      where: { workspaceId: workspace.id, userId: DEFAULT_AUTHOR_ID },
    });
    const { status, body } = await create();
    expect(status).toBe(404);
    expect(body).toMatchObject({ code: 'workspace.not_found' });
    expect(JSON.stringify(body)).not.toContain(channelId);
  });

  it('keeps the keys of two authors apart', async () => {
    const { create, member, wsMember, channelId } = await createdOnce();
    const theirs = await create({ userIds: [DEFAULT_AUTHOR_ID, wsMember.id] }, member.id);
    expect(theirs.status).toBe(201);
    expect(CreateGroupConversationResponseSchema.parse(theirs.body).channelId).not.toBe(channelId);
    expect(await countGroups()).toBe(2);
  });

  it.each([undefined, null])('creates a new group each time without a key (%s)', async (absent) => {
    const { create } = await createdOnce();
    expect((await create({ clientRequestId: absent })).status).toBe(201);
    expect((await create({ clientRequestId: absent })).status).toBe(201);
    expect(await countGroups()).toBe(3);
  });
});

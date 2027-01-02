import { createHash } from 'node:crypto';
import { ConflictException, Injectable } from '@nestjs/common';
import {
  CHANNEL_CHANGED_EVENT,
  CHANNEL_REMOVED_EVENT,
  CHANNEL_UPDATED_EVENT,
  DIRECT_MESSAGES_CHANGED_EVENT,
  type ChannelInviteResponse,
  type ChannelMembersResponse,
  type ChannelDetailsResponse,
  ChannelDetailsResponseSchema,
  type ChannelNameConflictResponse,
  type ChannelResponse,
  ChannelResponseSchema,
  type ChannelType,
  type ChannelUnread,
  type CreateChannelRequest,
  type CreateGroupConversationRequest,
  type CreateGroupConversationResponse,
  type GroupConversationKeyUsedResponse,
  type ListChannelInvitesResponse,
  ListChannelInvitesResponseSchema,
  type ListChannelsResponse,
  ListChannelsResponseSchema,
  type ListDirectMessagesResponse,
  ListDirectMessagesResponseSchema,
  type ListGroupConversationsResponse,
  ListGroupConversationsResponseSchema,
  type OpenDirectMessageResponse,
  type UpdateChannelMemberRoleRequest,
  type UpdateChannelRequest,
  type WorkspaceSlugParams,
  fieldConflictIssue,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { ActorContext } from '../../core/access/actor-context.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { userRoom } from '../../core/realtime/rooms.js';
import { ChannelsRepository, type UnreadRow } from './channels.repository.js';
import { VoiceRevocationService } from '../voice/voice-revocation.service.js';
import { apiError, errorBody } from '../../core/errors/api-error.js';
import { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import { SettingsService } from '../../core/settings/settings.service.js';

const HOUR_MS = 60 * 60 * 1_000;

interface ChannelRow {
  id: string;
  name: string | null;
  description: string;
  type: ChannelType;
  archivedAt: Date | null;
}

function toResponse(channel: ChannelRow): ChannelResponse {
  return {
    id: channel.id,
    name: channel.name ?? '',
    description: channel.description,
    type: channel.type,
    archivedAt: channel.archivedAt?.toISOString() ?? null,
  };
}

/** The unread state on the wire (UL-229/236): the seq as a decimal string, the counts as numbers. */
function toUnreadResponse(row: UnreadRow): ChannelUnread {
  return {
    lastReadSeq: row.lastReadSeq.toString(),
    unreadCount: Number(row.unreadCount),
    mentionCount: Number(row.mentionCount),
  };
}

/** What a request for a group asks for: the workspace and the people, in any order and letter case. */
function groupRequestHash(workspaceId: string, userIds: readonly string[]): string {
  const people = userIds.map((id) => id.toLowerCase()).sort();
  return createHash('sha256')
    .update([workspaceId, ...people].join(':'))
    .digest('hex');
}

@Injectable()
export class ChannelsService {
  constructor(
    private readonly repository: ChannelsRepository,
    private readonly access: AccessService,
    private readonly realtime: RealtimePublisher,
    private readonly voiceRevocations: VoiceRevocationService,
    private readonly settings: SettingsService,
    private readonly limits: UserRateLimits,
  ) {}

  /** The project of the route, or 404 — an invisible project is "not found" (ADR-0002 §0). */
  private async requireReadableProject(slug: string, key: string, userId: string) {
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    const project = workspace && (await this.repository.findProjectByKey(workspace.id, key));
    const user = { id: userId };
    if (
      !workspace ||
      !project ||
      !(await this.access.can(user, 'project.read', {
        workspaceId: workspace.id,
        projectId: project.id,
      }))
    ) {
      throw apiError(404, 'project.not_found');
    }
    return { user, workspace, project };
  }

  async listChannels(slug: string, key: string, userId: string): Promise<ListChannelsResponse> {
    const { user, workspace, project } = await this.requireReadableProject(slug, key, userId);
    const ids = await this.access.listReadableChannelIds(user, workspace.id, project.id);
    const channels = await this.repository.listByIds(ids, userId);
    return ListChannelsResponseSchema.parse(
      channels.map((channel) => ({ ...toResponse(channel), ...toUnreadResponse(channel) })),
    );
  }

  /** The caller's DMs in the workspace; 404 for anyone outside it (ADR-0002 §0). */
  async listDirectMessages(slug: string, userId: string): Promise<ListDirectMessagesResponse> {
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    if (!workspace || !(await this.access.getWorkspaceRole({ id: userId }, workspace.id))) {
      throw apiError(404, 'workspace.not_found');
    }
    // ADR-0007 §7.4: an impersonation session sees no DM, not even that one exists.
    if (ActorContext.isImpersonating()) return [];
    const conversations = await this.repository.listDirectMessages(workspace.id, userId);
    return ListDirectMessagesResponseSchema.parse(
      conversations.map((conversation) => ({ ...conversation, ...toUnreadResponse(conversation) })),
    );
  }

  /**
   * Opens, or creates on first use, the DM of the caller and another active member (UL-181). A new
   * DM is announced to both participants' live sessions after the commit (ADR-0006).
   */
  async openDirectMessage(
    slug: WorkspaceSlugParams['slug'],
    actorId: string,
    targetId: string,
  ): Promise<OpenDirectMessageResponse> {
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    const userId = actorId.toLowerCase();
    const peerId = targetId.toLowerCase();
    if (!workspace) throw apiError(404, 'workspace.not_found');

    const result = await this.repository.openDirectMessage(workspace.id, userId, peerId);
    if (result === 'workspace_not_found') throw apiError(404, 'workspace.not_found');
    if (result === 'self') throw apiError(403, 'channel.dm_self');
    if (result === 'peer_not_found') throw apiError(404, 'workspace.member_not_found');
    if (result === null) throw new Error('Direct message open returned no result');
    if (result.created) {
      await this.realtime.publishToChannel(result.channelId, DIRECT_MESSAGES_CHANGED_EVENT, {
        workspaceSlug: slug,
        channelId: result.channelId,
      });
    }
    return { channelId: result.channelId };
  }

  async listGroupConversations(
    slug: WorkspaceSlugParams['slug'],
    userId: string,
  ): Promise<ListGroupConversationsResponse> {
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    if (!workspace || !(await this.access.getWorkspaceRole({ id: userId }, workspace.id))) {
      throw apiError(404, 'workspace.not_found');
    }
    if (ActorContext.isImpersonating()) return [];
    const groups = await this.repository.listGroupConversations(workspace.id, userId);
    return ListGroupConversationsResponseSchema.parse(
      groups.map((group) => ({ ...group, ...toUnreadResponse(group) })),
    );
  }

  /**
   * Creates a group conversation, idempotently on `(author, clientRequestId)` when the client sends
   * the key (UL-1038): a repeat gets the group of the first call, as it is now, and announces nothing.
   *
   * The lookup before the creation is the usual path of a repeat. After a failed creation it is asked
   * once more: another copy of the request may have committed since, and then this one failed on the
   * unique index, or on a person who left the workspace right after that commit.
   */
  async createGroupConversation(
    slug: WorkspaceSlugParams['slug'],
    actorId: string,
    input: CreateGroupConversationRequest,
  ): Promise<CreateGroupConversationResponse> {
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    if (!workspace) throw apiError(404, 'workspace.not_found');

    const repeated = await this.findRepeatedGroup(workspace.id, actorId, input);
    if (repeated !== null) return repeated;
    try {
      // Only a new group counts (UL-920): a retry of a stored one is answered above. Inside the
      // `try`, so a copy refused while the first one commits is answered with its group.
      await this.limits.enforce('create', actorId);
      return await this.createNewGroup(slug, workspace.id, actorId, input);
    } catch (error) {
      const stored = await this.findRepeatedGroup(workspace.id, actorId, input);
      if (stored !== null) return stored;
      throw error;
    }
  }

  /**
   * What the author has made under the key of this request; `null` without a key or a group.
   *
   * The same key with other people is a 409, not the stored group: that one would open as if the
   * people just chosen were in it. So is a group the author has left: there is nothing to open, and a
   * 404 would leave the client in doubt about its key. The 409 names the group only while its author
   * can read it.
   */
  private async findRepeatedGroup(
    workspaceId: string,
    actorId: string,
    { userIds, clientRequestId }: CreateGroupConversationRequest,
  ): Promise<CreateGroupConversationResponse | null> {
    if (clientRequestId == null) return null;
    const group = await this.repository.findGroupByClientRequestId(actorId, clientRequestId);
    if (group === null) return null;
    const user = { id: actorId };
    if (!(await this.access.getWorkspaceRole(user, workspaceId))) {
      throw apiError(404, 'workspace.not_found');
    }
    const readable =
      group.workspaceId === workspaceId &&
      (await this.access.can(user, 'channel.read', { channel: group }));
    if (readable && group.clientRequestHash === groupRequestHash(workspaceId, userIds)) {
      return { channelId: group.id };
    }
    const response: GroupConversationKeyUsedResponse = {
      ...errorBody(409, 'channel.client_request_id_reused'),
      statusCode: 409,
      code: 'channel.client_request_id_reused',
      channelId: readable ? group.id : null,
    };
    throw new ConflictException(response);
  }

  private async createNewGroup(
    slug: WorkspaceSlugParams['slug'],
    workspaceId: string,
    actorId: string,
    { userIds, clientRequestId }: CreateGroupConversationRequest,
  ): Promise<CreateGroupConversationResponse> {
    const result = await this.repository.createGroupConversation(
      workspaceId,
      actorId,
      userIds,
      clientRequestId == null
        ? undefined
        : { clientRequestId, clientRequestHash: groupRequestHash(workspaceId, userIds) },
    );
    if (result === 'workspace_not_found') throw apiError(404, 'workspace.not_found');
    if (result === 'member_not_found') throw apiError(404, 'workspace.member_not_found');
    if (result === 'invalid_participants') {
      throw apiError(400, 'request.invalid', { message: 'Select at least two other participants' });
    }
    await this.realtime.publishToChannel(result.channelId, DIRECT_MESSAGES_CHANGED_EVENT, {
      workspaceSlug: slug,
      channelId: result.channelId,
    });
    return result;
  }

  async createChannel(
    slug: string,
    key: string,
    input: CreateChannelRequest,
    userId: string,
  ): Promise<ChannelResponse> {
    const { user, workspace, project } = await this.requireReadableProject(slug, key, userId);
    if (
      !(await this.access.can(user, 'channel.create', {
        workspaceId: workspace.id,
        projectId: project.id,
      }))
    ) {
      throw apiError(403, 'channel.create_forbidden');
    }

    const channel = await this.repository.createChannel(workspace.id, project.id, input, userId);
    if (channel === undefined) throw apiError(404, 'project.not_found');
    if (channel === null) {
      const response: ChannelNameConflictResponse = {
        statusCode: 409,
        code: 'channel.name_taken',
        message: 'Channel name is already in use',
        error: 'Conflict',
        issues: [fieldConflictIssue('name', 'channel.name_taken')],
      };
      throw new ConflictException(response);
    }
    return ChannelResponseSchema.parse(toResponse(channel));
  }

  async listInvites(
    slug: string,
    channelId: string,
    userId: string,
  ): Promise<ListChannelInvitesResponse> {
    const invites = await this.repository.listInvites(slug, channelId, userId);
    if (invites === 'channel_not_found') throw apiError(404, 'channel.not_found');
    if (invites === 'forbidden') throw apiError(403, 'channel.invite_forbidden');

    return ListChannelInvitesResponseSchema.parse(
      invites.map(({ id, recipientId, recipient, expiresAt }) => ({
        id,
        recipientId,
        recipientName: recipient.name,
        expiresAt: expiresAt.toISOString(),
      })),
    );
  }

  async createInvite(
    slug: string,
    channelId: string,
    recipientId: string,
    userId: string,
  ): Promise<ChannelInviteResponse> {
    const invite = await this.repository.createInvite(
      slug,
      channelId,
      userId,
      recipientId.toLowerCase(),
      this.settings.get('access.invite_ttl_hours') * HOUR_MS,
    );
    switch (invite) {
      case 'channel_not_found':
        throw apiError(404, 'channel.not_found');
      case 'forbidden':
        throw apiError(403, 'channel.invite_forbidden');
      case 'recipient_not_found':
        throw apiError(404, 'channel.invite_recipient_not_found');
      case 'already_member':
        throw apiError(409, 'channel.invite_already_member');
      default:
        return {
          id: invite.id,
          recipientId: invite.recipientId,
          expiresAt: invite.expiresAt.toISOString(),
        };
    }
  }

  async revokeInvite(
    slug: string,
    channelId: string,
    inviteId: string,
    userId: string,
  ): Promise<void> {
    const result = await this.repository.revokeInvite(slug, channelId, inviteId, userId);
    if (result === 'channel_not_found') throw apiError(404, 'channel.not_found');
    if (result === 'forbidden') throw apiError(403, 'channel.invite_forbidden');
    if (result === 'invite_not_found') throw apiError(404, 'invite.not_found');
  }

  async acceptInvite(
    slug: string,
    channelId: string,
    inviteId: string,
    userId: string,
  ): Promise<ChannelResponse> {
    const normalizedUserId = userId.toLowerCase();
    const channel = await this.repository.acceptInvite(
      slug,
      channelId,
      inviteId,
      userId,
      (tx, channelIds) =>
        this.voiceRevocations.rotate(tx, { channelIds, userId: normalizedUserId }),
    );
    if (channel === 'not_found') throw apiError(404, 'invite.not_found');
    if (channel === 'expired') throw apiError(410, 'invite.expired');
    return ChannelResponseSchema.parse(toResponse(channel));
  }

  async listMembers(
    slug: string,
    channelId: string,
    userId: string,
    includeBlocked = false,
  ): Promise<ChannelMembersResponse> {
    // The members query reads membership itself; an impersonation session first passes the
    // shared channel check, which hides PRIVATE, DM and GROUP (ADR-0007 §7.4).
    if (ActorContext.isImpersonating()) await this.access.assertCanRead({ id: userId }, channelId);
    const result = await this.repository.listMembers(slug, channelId, userId, includeBlocked);
    if (!result) throw apiError(404, 'channel.not_found');
    return result;
  }

  async removeMember(
    slug: string,
    channelId: string,
    actorId: string,
    targetId: string,
  ): Promise<void> {
    const result = await this.repository.removeMember(
      slug,
      channelId,
      actorId,
      targetId.toLowerCase(),
      (tx, channelIds) =>
        this.voiceRevocations.record(tx, {
          channelIds,
          userId: targetId.toLowerCase(),
        }),
    );
    if (result === 'channel_not_found') throw apiError(404, 'channel.not_found');
    if (result === 'forbidden') throw apiError(403, 'channel.member_remove_forbidden');
    if (result === 'member_not_found') throw apiError(404, 'channel.member_not_found');
    // Committed: the user gets no later message of this channel whatever this event does (the
    // readers are read per message, ADR-0006). The event only lets their open tabs tidy up.
    // Voice revocation is durable in Postgres from the same transaction and runs in the worker
    // (UL-767), so a worker restart or LiveKit outage never drops it.
    this.realtime.publish(userRoom(targetId), CHANNEL_REMOVED_EVENT, {
      channelIds: [channelId.toLowerCase()],
    });
  }

  async updateMemberRole(
    slug: WorkspaceSlugParams['slug'],
    channelId: string,
    actorId: string,
    targetId: string,
    { role }: UpdateChannelMemberRoleRequest,
  ): Promise<void> {
    const result = await this.repository.updateMemberRole(slug, channelId, actorId, targetId, role);
    if (result === 'channel_not_found') throw apiError(404, 'channel.not_found');
    if (result === 'member_not_found') throw apiError(404, 'channel.member_not_found');
    if (result === 'forbidden') throw apiError(403, 'channel.member_role_change_forbidden');
    if (result === 'last_admin') throw apiError(409, 'channel.last_admin');
    if (result === 'unchanged') return;
    // Committed: the target's open tabs refetch the channel and its roster, so the admin controls
    // follow the new role without a reload (ADR-0006). Only a UI hint, like `channel:removed`.
    this.realtime.publish(userRoom(targetId), CHANNEL_CHANGED_EVENT, {
      workspaceSlug: slug,
      channelId: channelId.toLowerCase(),
    });
  }

  async leaveChannel(
    slug: WorkspaceSlugParams['slug'],
    channelId: string,
    userId: string,
  ): Promise<void> {
    const normalizedUserId = userId.toLowerCase();
    const left = await this.repository.leaveChannel(slug, channelId, userId, (tx, channelIds) =>
      this.voiceRevocations.record(tx, {
        channelIds,
        userId: normalizedUserId,
      }),
    );
    if (left === 'channel_not_found') throw apiError(404, 'channel.not_found');

    this.realtime.publish(userRoom(userId), CHANNEL_REMOVED_EVENT, {
      channelIds: [channelId.toLowerCase()],
    });
    // Leaving the channel leaves its call too: the voice revocation committed with the leave.
    // A group's remaining participants refetch their group list and the open group, so its
    // participants and title drop the leaver (UL-475). Read after the commit, the readers no
    // longer include the leaver, who got `channel:removed` above.
    if (left.type === 'GROUP') {
      await this.realtime.publishToChannel(channelId.toLowerCase(), DIRECT_MESSAGES_CHANGED_EVENT, {
        workspaceSlug: slug,
        channelId: channelId.toLowerCase(),
      });
    }
    // The last admin left and the role went to the earliest member (ADR-0002 §6): their open tabs
    // refetch the channel and its roster, as after a promotion through `updateMemberRole`.
    if (left.successorId) {
      this.realtime.publish(userRoom(left.successorId), CHANNEL_CHANGED_EVENT, {
        workspaceSlug: slug,
        channelId: channelId.toLowerCase(),
      });
    }
  }

  async getChannel(
    slug: string,
    channelId: string,
    userId: string,
  ): Promise<ChannelDetailsResponse> {
    const channel = await this.access.assertCanRead({ id: userId }, channelId);
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    // An id minted under another workspace answers 404 under this slug.
    if (workspace?.id !== channel.workspaceId) {
      throw apiError(404, 'channel.not_found');
    }
    const canManageChannel = await this.access.can({ id: userId }, 'channel.manage', { channel });
    const projectKey =
      channel.projectId === null ? null : await this.repository.findProjectKey(channel.projectId);
    const directMessagePeer =
      channel.type === 'DM'
        ? await this.repository.findDirectMessagePeer(workspace.id, channel.id, userId)
        : undefined;
    const groupParticipants =
      channel.type === 'GROUP'
        ? await this.repository.findGroupParticipants(workspace.id, channel.id, userId)
        : undefined;
    return ChannelDetailsResponseSchema.parse({
      ...toResponse(channel),
      canManageChannel,
      projectKey,
      ...(directMessagePeer ? { directMessagePeer } : {}),
      ...(groupParticipants ? { groupParticipants } : {}),
    });
  }

  async updateChannel(
    slug: WorkspaceSlugParams['slug'],
    channelId: string,
    input: UpdateChannelRequest,
    userId: string,
  ): Promise<ChannelResponse> {
    const user = { id: userId };
    const channel = await this.access.assertCanRead(user, channelId);
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    if (workspace?.id !== channel.workspaceId) {
      throw apiError(404, 'channel.not_found');
    }
    if (!(await this.access.can(user, 'channel.manage', { channel }))) {
      throw apiError(403, 'channel.update_forbidden');
    }

    const updated = await this.repository.updateChannel(
      channelId,
      workspace.id,
      userId,
      input,
      ({ channelType, archivedAt, workspaceRole, projectRole, channelRole }) =>
        this.access.canManageChannel(
          workspaceRole,
          projectRole,
          channelRole,
          channelType,
          archivedAt,
        ),
    );
    if (updated === undefined) {
      throw apiError(404, 'channel.not_found');
    }
    if (updated === 'forbidden') {
      throw apiError(403, 'channel.update_forbidden');
    }
    if (updated === null) {
      const response: ChannelNameConflictResponse = {
        statusCode: 409,
        code: 'channel.name_taken',
        message: 'Channel name is already in use',
        error: 'Conflict',
        issues: [fieldConflictIssue('name', 'channel.name_taken')],
      };
      throw new ConflictException(response);
    }
    // Committed: every reader's open tabs refetch the channel and the workspace's channel lists,
    // so a rename, a new description or the archive show without a reload (UL-465, ADR-0006).
    // Only a UI hint, like `channel:removed`; the archive itself is enforced by the server.
    await this.realtime.publishToChannel(channelId.toLowerCase(), CHANNEL_UPDATED_EVENT, {
      workspaceSlug: slug,
      channelId: channelId.toLowerCase(),
    });
    return ChannelResponseSchema.parse(toResponse(updated));
  }
}

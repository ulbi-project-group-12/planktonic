import { ConflictException, Injectable, Logger } from '@nestjs/common';
import {
  type ChannelInviteResponse,
  type ChannelMembersResponse,
  type ChannelDetailsResponse,
  ChannelDetailsResponseSchema,
  type ChannelNameConflictResponse,
  type ChannelResponse,
  ChannelResponseSchema,
  type ChannelType,
  type CreateChannelRequest,
  type ListChannelsResponse,
  ListChannelsResponseSchema,
  type UpdateChannelRequest,
  fieldConflictIssue,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { RealtimeRooms } from '../../core/realtime/realtime-rooms.js';
import { ChannelsRepository } from './channels.repository.js';
import { apiError } from '../../core/errors/api-error.js';

const CHANNEL_INVITE_TTL_MS = 24 * 60 * 60 * 1_000;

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

@Injectable()
export class ChannelsService {
  private readonly logger = new Logger(ChannelsService.name);

  constructor(
    private readonly repository: ChannelsRepository,
    private readonly access: AccessService,
    private readonly realtimeRooms: RealtimeRooms,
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
    const channels = await this.repository.listByIds(ids);
    return ListChannelsResponseSchema.parse(channels.map(toResponse));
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
    // The insert is committed here. Sockets that connected before this channel existed join its
    // room without reconnecting; sockets that connect later get it in the handshake.
    await this.syncChannelRoom(channel.id, { join: 'all' });
    return ChannelResponseSchema.parse(toResponse(channel));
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
      CHANNEL_INVITE_TTL_MS,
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

  async acceptInvite(
    slug: string,
    channelId: string,
    inviteId: string,
    userId: string,
  ): Promise<ChannelResponse> {
    const channel = await this.repository.acceptInvite(slug, channelId, inviteId, userId);
    if (channel === 'not_found') throw apiError(404, 'invite.not_found');
    if (channel === 'expired') throw apiError(410, 'invite.expired');
    await this.syncChannelRoom(channelId, { join: [userId.toLowerCase()] });
    return ChannelResponseSchema.parse(toResponse(channel));
  }

  async listMembers(
    slug: string,
    channelId: string,
    userId: string,
  ): Promise<ChannelMembersResponse> {
    const result = await this.repository.listMembers(slug, channelId, userId);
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
    );
    if (result === 'channel_not_found') throw apiError(404, 'channel.not_found');
    if (result === 'forbidden') throw apiError(403, 'channel.member_remove_forbidden');
    if (result === 'member_not_found') throw apiError(404, 'channel.member_not_found');
    await this.syncChannelRoom(channelId, { leave: targetId.toLowerCase() });
  }

  /**
   * After a committed change, moves already open sockets in or out of the channel room by the
   * same ACL rule as the handshake: `join` users who may read the channel now (`'all'` for every
   * reader), `leave` a user who may not any more. Never fails the request: a missed change heals on
   * the next reconnect, which reads the rooms from the database again. Ids are compared lower-case,
   * the form Postgres returns, whatever case the route used.
   */
  private async syncChannelRoom(
    channelId: string,
    change: { join: readonly string[] | 'all' } | { leave: string },
  ): Promise<void> {
    const id = channelId.toLowerCase();
    if ('leave' in change) {
      const userId = change.leave.toLowerCase();
      // Fail safe: when the readers cannot be read, the user leaves the room anyway. Losing a
      // channel's events until a reconnect beats keeping a private channel's.
      const readers = await this.readersOrNull(id);
      if (!readers?.has(userId)) await this.realtimeRooms.leaveUserFromChannels(userId, [id]);
      return;
    }

    const readers = await this.readersOrNull(id);
    if (!readers) return;
    const joined = change.join === 'all' ? [...readers] : change.join.map((u) => u.toLowerCase());
    const join = joined.filter((userId) => readers.has(userId));
    if (join.length === 0) return;
    await this.realtimeRooms.joinUsersToChannel(join, id);

    // A removal that committed after the read above may have sent its leave before this join
    // landed, putting the user back. The join has been published by now, so read again and undo it
    // for anyone who lost access: this leave reaches every replica after the join (one stream).
    const after = await this.readersOrNull(id);
    for (const userId of join) {
      if (!after?.has(userId)) {
        await this.realtimeRooms.leaveUserFromChannels(userId, [id]);
      }
    }
  }

  private async readersOrNull(channelId: string): Promise<Set<string> | null> {
    try {
      return new Set(await this.access.listReadableUserIds(channelId));
    } catch (error) {
      this.logger.error(
        `Failed to read the readers of channel:${channelId} for its socket room`,
        error instanceof Error ? error.stack : String(error),
      );
      return null;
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
    return ChannelDetailsResponseSchema.parse({
      ...toResponse(channel),
      canManageChannel,
    });
  }

  async updateChannel(
    slug: string,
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
    return ChannelResponseSchema.parse(toResponse(updated));
  }
}

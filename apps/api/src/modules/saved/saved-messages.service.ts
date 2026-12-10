import { Injectable } from '@nestjs/common';
import {
  type ChannelSavedMessageIdsResponse,
  type ListSavedMessagesQuery,
  type ListSavedMessagesResponse,
  parseSavedCursor,
  savedCursor,
  type SavedMessageItem,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { toResponse } from '../messages/messages.service.js';
import { type SavedMessageRow, SavedMessagesRepository } from './saved-messages.repository.js';

function toItem(row: SavedMessageRow): SavedMessageItem {
  const { channel, ...message } = row.message;
  return {
    savedAt: row.createdAt.toISOString(),
    // The delete empties the stored body; this keeps a tombstone textless whatever the row says.
    message: { ...toResponse(message), body: message.deletedAt === null ? message.body : '' },
    channel: {
      id: channel.id,
      type: channel.type,
      name: channel.name,
      projectKey: channel.project?.key ?? null,
    },
  };
}

/**
 * Personal saved messages (UL-250). A save is the user's own mark: it needs read access to the
 * channel when it is made, and the list filters by the channels the user may read when it is
 * read (ADR-0002 §4, `listReadableChannelIds`). Rows are never deleted on a lost access, so a
 * user who is let back into a channel finds their saves there again.
 */
@Injectable()
export class SavedMessagesService {
  constructor(
    private readonly repository: SavedMessagesRepository,
    private readonly access: AccessService,
  ) {}

  /**
   * Saves a message of a channel the user may read: 404 for a channel they cannot read (as every
   * channel route), for a message not in it, and for a deleted one (nothing left to keep).
   */
  async save(channelId: string, messageId: string, userId: string): Promise<void> {
    const channel = await this.access.assertCanRead({ id: userId }, channelId);
    const message = await this.repository.findMessageInChannel(channel.id, messageId.toLowerCase());
    if (message?.deletedAt !== null) throw apiError(404, 'message.not_found');
    await this.repository.save(userId, message.id);
  }

  /**
   * Removes the caller's own save. No access check: it only ever touches the caller's row, and
   * the answer is the same whether or not the row existed, so it reveals nothing.
   */
  async remove(channelId: string, messageId: string, userId: string): Promise<void> {
    await this.repository.remove(userId, channelId.toLowerCase(), messageId.toLowerCase());
  }

  async listIdsInChannel(
    channelId: string,
    userId: string,
  ): Promise<ChannelSavedMessageIdsResponse> {
    const channel = await this.access.assertCanRead({ id: userId }, channelId);
    return { messageIds: await this.repository.listIdsInChannel(userId, channel.id) };
  }

  /** The workspace's "Saved" section: 404 for a workspace the user is not a member of. */
  async list(
    slug: string,
    userId: string,
    query: ListSavedMessagesQuery,
  ): Promise<ListSavedMessagesResponse> {
    const user = { id: userId };
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    if (!workspace || (await this.access.getWorkspaceRole(user, workspace.id)) === null) {
      throw apiError(404, 'workspace.not_found');
    }
    const channelIds = await this.access.listReadableChannelIds(user, workspace.id);
    if (channelIds.length === 0) return { items: [], nextCursor: null };
    const before = query.cursor === undefined ? undefined : parseSavedCursor(query.cursor);
    const rows = await this.repository.list(userId, channelIds, query.limit + 1, before);
    const items = rows.slice(0, query.limit).map(toItem);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        rows.length > query.limit && last ? savedCursor(last.savedAt, last.message.id) : null,
    };
  }
}

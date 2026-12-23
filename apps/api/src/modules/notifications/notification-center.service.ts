import { Injectable } from '@nestjs/common';
import type {
  ListNotificationsQuery,
  ListNotificationsResponse,
  NotificationItem,
  NotificationMessage,
  NotificationUnreadCountResponse,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import {
  type NotificationMessageRow,
  type NotificationRow,
  NotificationsRepository,
} from './notifications.repository.js';

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The payload of a row whose message the caller cannot read. A digest keeps only what it is about:
 * how many people wrote, who and in which replies is activity of the closed channel.
 */
function hiddenPayload(row: NotificationRow): Record<string, unknown> {
  const payload = asObject(row.payload);
  if (row.type !== 'thread_replies') return payload;
  return { channelId: payload.channelId, rootMessageId: payload.rootMessageId };
}

function toMessage(row: NotificationMessageRow): NotificationMessage {
  return {
    id: row.id,
    channelId: row.channelId,
    parentId: row.parentId,
    deleted: row.deletedAt !== null,
    channel: {
      type: row.channel.type,
      name: row.channel.name,
      workspaceSlug: row.channel.workspace.slug,
    },
  };
}

/**
 * The reading side of the notification center (UL-341): the caller's own notifications only,
 * newest first. Access is checked when the list is read (ADR-0002 §4): a `MESSAGE` row from a
 * channel the caller can no longer read keeps its place, but its `message` is `null`, so it names
 * neither the channel nor the message.
 */
@Injectable()
export class NotificationCenterService {
  constructor(
    private readonly repository: NotificationsRepository,
    private readonly access: AccessService,
  ) {}

  async list(userId: string, query: ListNotificationsQuery): Promise<ListNotificationsResponse> {
    const rows = await this.repository.list(userId, query.limit + 1, query.cursor?.toLowerCase());
    const page = rows.slice(0, query.limit);
    const items = await this.itemsForRows(userId, page);
    const last = items.at(-1);
    return { items, nextCursor: rows.length > query.limit && last ? last.id : null };
  }

  /**
   * The items of rows `userId` owns, by exactly the rules of the center's list: the access check
   * included (UL-342). The realtime event of a new notification is built here, so a client cannot
   * learn from a socket what `GET /notifications` would never show it.
   */
  async itemsForRows(
    userId: string,
    rows: readonly NotificationRow[],
  ): Promise<NotificationItem[]> {
    const messages = await this.readableMessages(userId, rows);
    return rows.map((row): NotificationItem => this.toItem(row, messages));
  }

  private toItem(
    row: NotificationRow,
    messages: Map<string, NotificationMessage>,
  ): NotificationItem {
    const message = row.entityType === 'MESSAGE' ? (messages.get(row.entityId) ?? null) : null;
    return {
      id: row.id,
      type: row.type,
      entityType: row.entityType,
      entityId: row.entityId,
      payload: message === null ? hiddenPayload(row) : asObject(row.payload),
      groupKey: row.groupKey,
      createdAt: row.createdAt.toISOString(),
      readAt: row.readAt?.toISOString() ?? null,
      actor: row.actor,
      message,
    };
  }

  /** The page's messages whose channel the caller may read now, by id. */
  private async readableMessages(
    userId: string,
    rows: readonly NotificationRow[],
  ): Promise<Map<string, NotificationMessage>> {
    const ids = [
      ...new Set(rows.filter((row) => row.entityType === 'MESSAGE').map((row) => row.entityId)),
    ];
    if (ids.length === 0) return new Map();
    const [found, readable] = await Promise.all([
      this.repository.findMessages(ids),
      this.access.listAllReadableChannelIds({ id: userId }),
    ]);
    const channels = new Set(readable);
    return new Map(
      found.filter((row) => channels.has(row.channelId)).map((row) => [row.id, toMessage(row)]),
    );
  }

  async unreadCount(userId: string): Promise<NotificationUnreadCountResponse> {
    return { unreadCount: await this.repository.countUnread(userId) };
  }
}

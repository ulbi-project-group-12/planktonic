import { Injectable } from '@nestjs/common';
import {
  NotificationKey,
  type NotificationEntityType,
  type NotificationLevel,
  type NotificationType,
  DEFAULT_NOTIFICATION_LEVEL,
} from '@app/contracts';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { NotificationLevelRepository } from './notification-level.repository.js';
import { NotificationsRepository } from './notifications.repository.js';

/** One notification for one user, as a source handler asks for it (docs/notifications.md). */
export interface NotifyInput {
  userId: string;
  /** Who caused it; `null` for the scheduler. Never notified about their own action (rule A1). */
  actorId: string | null;
  workspaceId: string;
  type: NotificationType;
  entityType: NotificationEntityType;
  entityId: string;
  /** The type's own fields; never message text. */
  payload: Prisma.InputJsonObject;
  /** From the ids of the source event, never the clock: a retry computes the same key. */
  dedupeKey: string;
  groupKey?: string | null;
  /** The channel it comes from; with it the recipient's level applies to channel-scoped types. */
  channelId?: string | null;
}

export type NotifyOutcome = 'created' | 'duplicate' | 'own_action' | 'muted';

/** Stored levels of one channel, by user id; a user who is not in it is at the default. */
export type ChannelLevels = ReadonlyMap<string, NotificationLevel>;

/**
 * The types a channel level governs (docs/notifications.md A4), each with the levels that drop
 * it. Every other type is addressed to the person directly and is never muted by a channel.
 */
const MUTED_AT: Partial<Record<NotificationType, readonly NotificationLevel[]>> = {
  mention: ['NONE'],
  thread_replies: ['MENTIONS', 'NONE'],
};

/**
 * The one writer of notifications (UL-341, docs/notifications.md "How a notification is made").
 * The row is the in-app notification and exists whatever happens to external delivery. That is
 * decided later, by the `notification.created` event written with the row (UL-356); this service
 * knows nothing about it (Telegram, push).
 */
@Injectable()
export class NotificationService {
  constructor(
    private readonly repository: NotificationsRepository,
    private readonly levels: NotificationLevelRepository,
    private readonly outbox: OutboxService,
  ) {}

  /**
   * The levels of many recipients, read together. A caller that notifies a whole channel reads them
   * once and passes them to every `notify()`, instead of reading them for each person.
   */
  channelLevels(
    channelId: string,
    userIds: readonly string[],
    client?: Prisma.TransactionClient,
  ): Promise<ChannelLevels> {
    return this.levels.findMany(
      userIds.map((userId) => userId.toLowerCase()),
      channelId,
      client,
    );
  }

  /**
   * Writes the notification unless the recipient is the actor (rule A1), their channel level drops
   * it (rule A4, read now, so a retry after a change follows the new level) or they already have
   * one with this `dedupeKey` (rule A2: the unique index absorbs the repeat, there is no "find,
   * then create"). A written row and its `notification.created` event commit together: enqueued after
   * the insert instead, a crash between the two would lose the delivery for good, as the retry finds a
   * duplicate. Safe to call again for the same event. `known` is the answer of
   * `channelLevels` for `input.channelId`, when the caller has it; `client` is the caller's
   * transaction, to write inside it.
   */
  async notify(
    input: NotifyInput,
    known?: ChannelLevels,
    client?: Prisma.TransactionClient,
  ): Promise<NotifyOutcome> {
    const userId = input.userId.toLowerCase();
    if (input.actorId !== null && input.actorId.toLowerCase() === userId) return 'own_action';
    if (await this.isMuted(userId, input, known)) return 'muted';
    const created = await this.repository.insertUnlessDuplicate(
      {
        userId,
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        type: input.type,
        entityType: input.entityType,
        entityId: input.entityId,
        payload: input.payload,
        dedupeKey: NotificationKey.parse(input.dedupeKey),
        groupKey: input.groupKey == null ? null : NotificationKey.parse(input.groupKey),
      },
      (tx, notificationId) => this.outbox.add(tx, 'notification.created', { notificationId }),
      client,
    );
    return created !== null ? 'created' : 'duplicate';
  }

  private async isMuted(
    userId: string,
    { type, channelId }: NotifyInput,
    known: ChannelLevels | undefined,
  ): Promise<boolean> {
    const mutedAt = MUTED_AT[type];
    if (!mutedAt || !channelId) return false;
    const level = known
      ? (known.get(userId) ?? DEFAULT_NOTIFICATION_LEVEL)
      : await this.levels.find(userId, channelId);
    return mutedAt.includes(level);
  }
}

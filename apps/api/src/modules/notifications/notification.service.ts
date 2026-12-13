import { Injectable } from '@nestjs/common';
import {
  NotificationKey,
  type NotificationEntityType,
  type NotificationType,
} from '@app/contracts';
import type { Prisma } from '../../generated/prisma/client.js';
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
}

export type NotifyOutcome = 'created' | 'duplicate' | 'own_action';

/**
 * The one writer of notifications (UL-341, docs/notifications.md "How a notification is made").
 * The row is the in-app notification and exists whatever happens to external delivery, which a
 * later step decides on its own; this service knows nothing about channels.
 */
@Injectable()
export class NotificationService {
  constructor(private readonly repository: NotificationsRepository) {}

  /**
   * Writes the notification unless the recipient is the actor (rule A1) or already has one with
   * this `dedupeKey` (rule A2: the unique index absorbs the repeat, there is no "find, then
   * create"). Safe to call again for the same event.
   */
  async notify(input: NotifyInput): Promise<NotifyOutcome> {
    const userId = input.userId.toLowerCase();
    if (input.actorId !== null && input.actorId.toLowerCase() === userId) return 'own_action';
    const created = await this.repository.insertUnlessDuplicate({
      userId,
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      type: input.type,
      entityType: input.entityType,
      entityId: input.entityId,
      payload: input.payload,
      dedupeKey: NotificationKey.parse(input.dedupeKey),
      groupKey: input.groupKey == null ? null : NotificationKey.parse(input.groupKey),
    });
    return created ? 'created' : 'duplicate';
  }
}

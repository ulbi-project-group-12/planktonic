import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { findMentionNames } from '../../messages/mention-names.repository.js';
import type { FailReason, SkipReason } from './delivery.js';

/** The channel of every row here until web push has a delivery of its own (UL-362). */
const TELEGRAM = 'TELEGRAM';

const UNKNOWN_OUTCOME = 'unknown_outcome' satisfies FailReason;
const GAVE_UP = 'gave_up' satisfies FailReason;

/**
 * The state of Telegram deliveries (UL-356), and the reads a send is decided on. Every change names
 * the state it starts from, in one statement, so of two workers with one row only the first moves it.
 * Times are the database's.
 */
@Injectable()
export class NotificationDeliveryRepository {
  constructor(private readonly prisma: PrismaService) {}

  findNotification(id: string) {
    return this.prisma.notification.findUnique({
      where: { id },
      select: {
        userId: true,
        type: true,
        entityId: true,
        payload: true,
        createdAt: true,
        readAt: true,
        actor: { select: { name: true } },
        user: { select: { telegramChatId: true, deactivatedAt: true, locale: true, tz: true } },
      },
    });
  }

  /** Writes the delivery unless it exists, and returns its state either way. */
  async open(notificationId: string, userId: string) {
    await this.prisma.notificationDelivery.createMany({
      data: [{ notificationId, channel: TELEGRAM, userId }],
      skipDuplicates: true,
    });
    return this.find(notificationId);
  }

  find(notificationId: string) {
    return this.prisma.notificationDelivery.findUnique({
      where: { notificationId_channel: { notificationId, channel: TELEGRAM } },
      select: { state: true, sendAfter: true },
    });
  }

  /**
   * The last step before the call. False: another worker has it, it is over, or since the message was
   * composed the notification was read, the chat unlinked or changed, or the account closed.
   */
  async claim(notificationId: string, chatId: bigint): Promise<boolean> {
    const count = await this.prisma.$executeRaw`
      UPDATE notification_deliveries SET state = 'SENDING', updated_at = now()
      WHERE notification_id = ${notificationId}::uuid AND channel = 'TELEGRAM' AND state = 'PENDING'
        AND EXISTS (
          SELECT 1 FROM notifications n JOIN users u ON u.id = n.user_id
          WHERE n.id = ${notificationId}::uuid AND n.read_at IS NULL
            AND u.telegram_chat_id = ${chatId}::bigint AND u.deactivated_at IS NULL)`;
    return count === 1;
  }

  async skip(notificationId: string, reason: SkipReason): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE notification_deliveries SET state = 'SKIPPED', skip_reason = ${reason}, updated_at = now()
      WHERE notification_id = ${notificationId}::uuid AND channel = 'TELEGRAM' AND state = 'PENDING'`;
  }

  /**
   * Also from an unknown outcome: a worker that lost its job while it waited for Telegram still got the
   * answer, and now the outcome is known.
   */
  async sent(notificationId: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE notification_deliveries SET state = 'SENT', skip_reason = NULL, updated_at = now()
      WHERE notification_id = ${notificationId}::uuid AND channel = 'TELEGRAM'
        AND (state = 'SENDING' OR (state = 'FAILED' AND skip_reason = ${UNKNOWN_OUTCOME}))`;
  }

  /**
   * The call delivered nothing: the next try may claim the row again. Like `sent`, also from an unknown
   * outcome written meanwhile. Only the worker whose call ended may ask for it: a row is claimed from
   * PENDING alone, so until then no other call of it can have started.
   */
  async putBack(notificationId: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE notification_deliveries SET state = 'PENDING', skip_reason = NULL, updated_at = now()
      WHERE notification_id = ${notificationId}::uuid AND channel = 'TELEGRAM'
        AND (state = 'SENDING' OR (state = 'FAILED' AND skip_reason = ${UNKNOWN_OUTCOME}))`;
  }

  /** Ends a claimed delivery. False when it was not in SENDING any more. */
  async fail(notificationId: string, reason: FailReason): Promise<boolean> {
    const count = await this.prisma.$executeRaw`
      UPDATE notification_deliveries SET state = 'FAILED', skip_reason = ${reason}, updated_at = now()
      WHERE notification_id = ${notificationId}::uuid AND channel = 'TELEGRAM' AND state = 'SENDING'`;
    return count === 1;
  }

  /** Claimed longer ago than any call lasts: the worker died between the claim and the mark. */
  async failInterrupted(olderThanMs: number): Promise<number> {
    return this.prisma.$executeRaw`
      UPDATE notification_deliveries
      SET state = 'FAILED', skip_reason = ${UNKNOWN_OUTCOME}, updated_at = now()
      WHERE state = 'SENDING' AND channel = 'TELEGRAM'
        AND updated_at < now() - ${olderThanMs}::int * interval '1 millisecond'`;
  }

  /** Waiting for too long past its time. */
  async giveUpOld(olderThanMs: number): Promise<number> {
    return this.prisma.$executeRaw`
      UPDATE notification_deliveries
      SET state = 'FAILED', skip_reason = ${GAVE_UP}, updated_at = now()
      WHERE state = 'PENDING' AND channel = 'TELEGRAM'
        AND send_after < now() - ${olderThanMs}::int * interval '1 millisecond'`;
  }

  /** One page of the deliveries due for longer than that, oldest first, after `after`. */
  listOverdue(olderThanMs: number, limit: number, after?: OverdueDelivery) {
    // The first page starts before every row: the smallest time and id there are.
    const { sendAfter, notificationId } = after ?? FIRST;
    return this.prisma.$queryRaw<OverdueDelivery[]>`
      SELECT notification_id::text AS "notificationId", send_after AS "sendAfter"
      FROM notification_deliveries
      WHERE state = 'PENDING' AND channel = 'TELEGRAM'
        AND send_after < now() - ${olderThanMs}::int * interval '1 millisecond'
        AND (send_after, notification_id) > (${sendAfter}, ${notificationId}::uuid)
      ORDER BY send_after, notification_id
      LIMIT ${limit}`;
  }

  /** The message and whether it still mentions this person. The channel is read on its own, later. */
  findMessage(id: string, userId: string) {
    return this.prisma.message.findUnique({
      where: { id },
      select: {
        channelId: true,
        parentId: true,
        deletedAt: true,
        body: true,
        bodyText: true,
        author: { select: { name: true } },
        mentions: { where: { userId }, select: { id: true } },
      },
    });
  }

  findChannel(id: string) {
    return this.prisma.channel.findUnique({
      where: { id },
      select: {
        type: true,
        name: true,
        workspaceId: true,
        workspace: { select: { slug: true } },
      },
    });
  }

  findMentionNames(workspaceId: string, body: string): Promise<Map<string, string>> {
    return findMentionNames(this.prisma, workspaceId, [body]);
  }

  findTask(id: string) {
    return this.prisma.task.findUnique({
      where: { id },
      select: {
        number: true,
        title: true,
        assigneeId: true,
        blockedReason: true,
        dueAt: true,
        column: { select: { category: true } },
        project: {
          select: {
            id: true,
            key: true,
            workspaceId: true,
            workspace: { select: { slug: true } },
          },
        },
      },
    });
  }

  findStandupRun(id: string) {
    return this.prisma.standupRun.findUnique({
      where: { id },
      select: {
        localDate: true,
        config: {
          select: {
            tz: true,
            project: {
              select: {
                id: true,
                key: true,
                workspaceId: true,
                workspace: { select: { slug: true } },
              },
            },
          },
        },
      },
    });
  }
}

export interface OverdueDelivery {
  notificationId: string;
  sendAfter: Date;
}

const FIRST: OverdueDelivery = {
  notificationId: '00000000-0000-0000-0000-000000000000',
  sendAfter: new Date(0),
};

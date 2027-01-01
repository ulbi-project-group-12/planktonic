import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { NotificationDeliveryState } from '../../../generated/prisma/enums.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { GITHUB_PROVIDER } from '../../auth/github/github.repository.js';
import { findMentionNames } from '../../messages/mention-names.repository.js';
import type { DeliveryPlan } from '../quiet-time.js';
import {
  type FailReason,
  HELD_SPACING_MS,
  type QuietSettings,
  type SkipReason,
} from './delivery.js';

/** The channel of every row here until web push has a delivery of its own (UL-362). */
const TELEGRAM = 'TELEGRAM';

const UNKNOWN_OUTCOME = 'unknown_outcome' satisfies FailReason;
const GAVE_UP = 'gave_up' satisfies FailReason;

/**
 * The state of Telegram deliveries (UL-356), and the reads a send is decided on. Every change names
 * the state it starts from, in one statement, so of two workers with one row only the first moves it.
 * Times are the database's, but for `send_after`: the worker counts it, with the delay of the job.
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
        user: {
          select: {
            telegramChatId: true,
            deactivatedAt: true,
            locale: true,
            dndUntil: true,
            tz: true,
            workHours: true,
          },
        },
      },
    });
  }

  /** Writes the delivery unless it exists, and returns it either way. An existing one keeps its time. */
  async open(notificationId: string, userId: string, { external, sendAt }: DeliveryPlan) {
    const { count } = await this.prisma.notificationDelivery.createMany({
      data: [{ notificationId, channel: TELEGRAM, userId, sendAfter: sendAt }],
      skipDuplicates: true,
    });
    const created = count === 1;
    if (created && external === 'deferred') await this.hold(notificationId, userId, sendAt);
    const delivery = await this.find(notificationId);
    return delivery && { ...delivery, created };
  }

  /** What quiet time is decided on right now; null when the person is gone. */
  findQuietSettings(userId: string): Promise<QuietSettings | null> {
    return this.prisma.user.findUnique({
      where: { id: userId },
      select: { dndUntil: true, tz: true, workHours: true },
    });
  }

  /**
   * Lets a waiting delivery wait until quiet time ends, at the first moment from then on that is a full
   * step away from every other waiting delivery of the person (UL-358). A count of them or the last one
   * would not do: rows leave, are held again, or still wait for another end. Returns its new time, or
   * null when it does not wait any more.
   */
  async hold(notificationId: string, userId: string, until: Date): Promise<Date | null> {
    const from = until.toISOString();
    return this.withPlaces(userId, async (tx) => {
      const [held] = await tx.$queryRaw<{ sendAfter: Date }[]>`
        WITH step AS (
          SELECT ${from}::timestamptz AS start,
            ${HELD_SPACING_MS}::int * interval '1 millisecond' AS length
        ), taken AS (
          SELECT send_after AS at, lead(send_after) OVER (ORDER BY send_after) AS next
          FROM notification_deliveries, step
          WHERE user_id = ${userId}::uuid AND state = 'PENDING' AND channel = 'TELEGRAM'
            AND notification_id <> ${notificationId}::uuid AND send_after > start - length
        ), free AS (
          SELECT start AS at FROM step
          WHERE NOT EXISTS (SELECT 1 FROM taken WHERE taken.at < start + length)
          UNION ALL
          SELECT at + length FROM taken, step WHERE next IS NULL OR next >= at + 2 * length
        )
        UPDATE notification_deliveries SET send_after = (SELECT min(at) FROM free)
        WHERE notification_id = ${notificationId}::uuid AND channel = 'TELEGRAM' AND state = 'PENDING'
        RETURNING send_after AS "sendAfter"`;
      return held?.sendAfter ?? null;
    });
  }

  /**
   * All waiting deliveries of a person. The held ones, oldest first, get new times from `from` on; one
   * whose time has come keeps it, as its job may be between two tries (UL-358).
   *
   * The same change may come twice, while the first messages leave. So the new times start a full step
   * after the last one that is due, and not before a held one that is at most a step away: that one
   * keeps its distance from a message that was sent already, which no index finds by its person.
   */
  moveHeld(userId: string, from: Date, now: Date): Promise<WaitingDelivery[]> {
    return this.withPlaces(
      userId,
      (tx) => tx.$queryRaw<WaitingDelivery[]>`
      WITH waiting AS (
        SELECT notification_id, send_after, send_after > ${now.toISOString()}::timestamptz AS held
        FROM notification_deliveries
        WHERE user_id = ${userId}::uuid AND channel = 'TELEGRAM' AND state = 'PENDING'
        ORDER BY notification_id FOR UPDATE
      ), step AS (
        SELECT ${from.toISOString()}::timestamptz AS start,
          ${HELD_SPACING_MS}::int * interval '1 millisecond' AS length
      ), first AS (
        SELECT greatest(
          start,
          (SELECT max(send_after) FROM waiting WHERE NOT held) + length,
          (SELECT min(send_after) FROM waiting WHERE held AND send_after <= start + length)
        ) AS at FROM step
      ), placed AS (
        SELECT notification_id,
          at + (row_number() OVER (ORDER BY notification_id) - 1) * length AS send_after
        FROM waiting, first, step WHERE held
      ), moved AS (
        UPDATE notification_deliveries d SET send_after = placed.send_after
        FROM placed WHERE d.notification_id = placed.notification_id AND d.channel = 'TELEGRAM'
        RETURNING d.notification_id, d.send_after
      )
      SELECT notification_id::text AS "notificationId", send_after AS "sendAfter", true AS held
      FROM moved
      UNION ALL
      SELECT notification_id::text, send_after, false FROM waiting WHERE NOT held`,
    );
  }

  /**
   * One at a time gives out times to a person's deliveries: two at once would not see each other's. The
   * lock is a statement of its own, so the next one reads what the holder before it wrote.
   */
  private withPlaces<T>(
    userId: string,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`telegram_places:${userId}`}))`;
      return work(tx);
    });
  }

  find(notificationId: string) {
    return this.prisma.notificationDelivery.findUnique({
      where: { notificationId_channel: { notificationId, channel: TELEGRAM } },
      select: { userId: true, state: true, sendAfter: true },
    });
  }

  /**
   * The last step before the call. False: another worker has it, it is over, or since the message was
   * composed the notification was read, the chat unlinked or changed, or the account closed.
   *
   * Nor if any setting of quiet time differs from the ones the caller decided on (UL-358). Equality, not
   * `dnd_until <= now()`: it covers the hours and the zone too, and does not compare two clocks.
   */
  async claim(notificationId: string, chatId: bigint, quiet: QuietSettings): Promise<boolean> {
    const workHours = quiet.workHours === null ? null : JSON.stringify(quiet.workHours);
    const count = await this.prisma.$executeRaw`
      UPDATE notification_deliveries SET state = 'SENDING', updated_at = now()
      WHERE notification_id = ${notificationId}::uuid AND channel = 'TELEGRAM' AND state = 'PENDING'
        AND EXISTS (
          SELECT 1 FROM notifications n JOIN users u ON u.id = n.user_id
          WHERE n.id = ${notificationId}::uuid AND n.read_at IS NULL
            AND u.telegram_chat_id = ${chatId}::bigint AND u.deactivated_at IS NULL
            AND u.dnd_until IS NOT DISTINCT FROM ${quiet.dndUntil?.toISOString() ?? null}::timestamptz
            AND u.tz = ${quiet.tz}
            AND NULLIF(u.work_hours, 'null'::jsonb) IS NOT DISTINCT FROM ${workHours}::jsonb)`;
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
    await this.answered(notificationId, 'SENT', null);
  }

  /** The chat is closed to the bot (UL-357): nobody there to send it to. */
  async blocked(notificationId: string): Promise<void> {
    await this.answered(notificationId, 'SKIPPED', 'blocked');
  }

  /** Telegram refuses this very message, whenever it comes (UL-357). */
  async rejected(notificationId: string): Promise<void> {
    await this.answered(notificationId, 'FAILED', 'rejected');
  }

  /**
   * The call delivered nothing: the next try may claim the row again. Like `sent`, also from an unknown
   * outcome written meanwhile. Only the worker whose call ended may ask for it: a row is claimed from
   * PENDING alone, so until then no other call of it can have started.
   */
  async putBack(notificationId: string): Promise<void> {
    await this.answered(notificationId, 'PENDING', null);
  }

  /** What Telegram's answer makes of the row whose call it answers. */
  private async answered(
    notificationId: string,
    state: NotificationDeliveryState,
    reason: SkipReason | FailReason | null,
  ): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE notification_deliveries
      SET state = ${state}::notification_delivery_state, skip_reason = ${reason}::text, updated_at = now()
      WHERE notification_id = ${notificationId}::uuid AND channel = 'TELEGRAM'
        AND (state = 'SENDING' OR (state = 'FAILED' AND skip_reason = ${UNKNOWN_OUTCOME}))`;
  }

  /** How many due messages to the person are older than this one: its place in their chat (UL-357). */
  async countAhead(
    notificationId: string,
    userId: string,
    sendAfter: Date,
    now: Date,
  ): Promise<number> {
    const [row] = await this.prisma.$queryRaw<{ ahead: number }[]>`
      SELECT count(*)::int AS ahead FROM notification_deliveries
      WHERE user_id = ${userId}::uuid AND channel = 'TELEGRAM' AND state = 'PENDING'
        AND send_after <= ${now.toISOString()}::timestamptz
        AND (send_after, notification_id)
          < (${sendAfter.toISOString()}::timestamptz, ${notificationId}::uuid)`;
    return row?.ahead ?? 0;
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

  /**
   * A pull request, and whether the person is asked for its review now, by their linked account.
   * Not an access check: who sees `projectRepoId` is for `AccessService.canSeeRepo` to say.
   */
  async findPullRequest(id: string, userId: string) {
    const account = await this.prisma.externalAccount.findUnique({
      where: { userId_provider: { userId, provider: GITHUB_PROVIDER } },
      select: { providerAccountId: true },
    });
    const found = await this.prisma.pullRequest.findUnique({
      where: { id },
      select: {
        number: true,
        title: true,
        url: true,
        state: true,
        projectRepoId: true,
        projectRepo: { select: { fullName: true } },
        reviewRequests: { select: { githubUserId: true } },
      },
    });
    if (found === null) return null;
    const { reviewRequests, ...pullRequest } = found;
    const isAsked = reviewRequests.some(
      ({ githubUserId }) => String(githubUserId) === account?.providerAccountId,
    );
    return { ...pullRequest, isAsked };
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

export interface WaitingDelivery extends OverdueDelivery {
  /** Its time had not come yet, and is a new one now. */
  held: boolean;
}

const FIRST: OverdueDelivery = {
  notificationId: '00000000-0000-0000-0000-000000000000',
  sendAfter: new Date(0),
};

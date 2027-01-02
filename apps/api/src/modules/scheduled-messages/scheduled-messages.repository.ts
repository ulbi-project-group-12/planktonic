import { randomUUIDv7 } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { SCHEDULED_MESSAGES_PENDING_MAX } from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma, ScheduledMessageStatus } from '../../generated/prisma/client.js';
import { SCHEDULE_ALREADY_SENT, wasSentWith } from '../messages/scheduled-key.js';

export interface ScheduledMessageRow {
  id: string;
  channelId: string;
  authorId: string;
  clientMsgId: string;
  body: string;
  sendAt: Date;
  status: ScheduledMessageStatus;
  failureCode: string | null;
  messageId: string | null;
  version: number;
  createdAt: Date;
}

/** Statuses the author may still edit, move, send now or delete. */
const EDITABLE: ScheduledMessageStatus[] = [
  ScheduledMessageStatus.PENDING,
  ScheduledMessageStatus.FAILED,
];

/** Statuses the author sees in the list: a sent one is an ordinary message by then. */
const LISTED: ScheduledMessageStatus[] = [
  ScheduledMessageStatus.PENDING,
  ScheduledMessageStatus.SENDING,
  ScheduledMessageStatus.FAILED,
];

/**
 * Failures that mean the key belongs to another message for good. Moving or sending such a one again
 * gives it a key of its own (UL-1051), or it could never go out.
 */
const KEY_TAKEN: readonly (string | null)[] = [
  SCHEDULE_ALREADY_SENT,
  'message.client_msg_id_reused',
];

/** A new key for a message that can never go out under its own; nothing for any other. */
function freeKey({ failureCode }: { failureCode: string | null }): { clientMsgId?: string } {
  return KEY_TAKEN.includes(failureCode) ? { clientMsgId: randomUUIDv7() } : {};
}

/** Why a change to the author's own scheduled message did not apply. */
export type ScheduledChangeRefusal = 'not_found' | 'sending';

/**
 * The sender no longer holds the version it claimed (UL-590): it froze, the sweep released the
 * message, and the author or another sender moved it on. Thrown inside the insert's transaction, so
 * the message rolls back. Not an `HttpException`: nobody is answered with it.
 */
export class SendSupersededError extends Error {
  constructor() {
    super('The scheduled message was released and changed while it was being sent');
    this.name = 'SendSupersededError';
  }
}

/** Prisma's error code for a unique-constraint violation. */
const UNIQUE_VIOLATION = 'P2002';

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === UNIQUE_VIOLATION;
}

/**
 * Storage of scheduled messages (UL-201). Every change is a conditional update on the status (and,
 * for a queued job, on the version it was queued for), so a concurrent edit, a "send now" and the
 * worker never both act on one row: whichever commits first wins and the others see it.
 */
@Injectable()
export class ScheduledMessagesRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Stores a new scheduled message, idempotently on `(authorId, clientMsgId)`: a retry returns the
   * row the first request stored (`created: false`), whatever it says now.
   *
   * After a lost answer the author may have sent the same message as an ordinary one under this key
   * (UL-1039). Then the row is stored settled, sent or failed, and never waits for a time (UL-1051).
   * The channel row is locked against the insert of a message: either that insert settles this row,
   * or this one sees its message.
   *
   * `'limit'` when the row would be one more than `SCHEDULED_MESSAGES_PENDING_MAX` pending ones of
   * the author (UL-920). They are counted under a lock of the author's creates, so two at once cannot
   * both take the last place. A stored key is not refused, and neither is a key that is a message
   * already: neither adds a pending row. Only a create is capped: a failed one moved to a new time
   * waits again whatever the count.
   */
  async create(data: {
    channelId: string;
    authorId: string;
    clientMsgId: string;
    body: string;
    sendAt: Date;
  }): Promise<{ row: ScheduledMessageRow; created: boolean } | 'limit'> {
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        // Taken first, and by this method only, so it closes no cycle with the row locks below.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`scheduled_pending:${data.authorId}`}))`;
        await tx.$queryRaw`SELECT id FROM channels WHERE id = ${data.channelId}::uuid FOR SHARE`;
        const message = await tx.message.findUnique({
          where: {
            authorId_clientMsgId: { authorId: data.authorId, clientMsgId: data.clientMsgId },
          },
        });
        const isTaken =
          message !== null &&
          message.channelId === data.channelId.toLowerCase() &&
          message.parentId === null;
        if (!isTaken) {
          const pending = await tx.scheduledMessage.count({
            where: { authorId: data.authorId, status: ScheduledMessageStatus.PENDING },
          });
          if (pending >= SCHEDULED_MESSAGES_PENDING_MAX) {
            const stored = await tx.scheduledMessage.count({
              where: { authorId: data.authorId, clientMsgId: data.clientMsgId },
            });
            // A stored key goes on to the insert, which meets the unique index as any repeat does.
            if (stored === 0) return 'limit' as const;
          }
          return tx.scheduledMessage.create({ data });
        }
        const isSent = wasSentWith(
          { body: data.body, isUnchanged: true },
          { ...message, isForward: message.forwardedFromId !== null },
        );
        return tx.scheduledMessage.create({
          data: {
            ...data,
            ...(isSent
              ? { status: ScheduledMessageStatus.SENT, messageId: message.id }
              : { status: ScheduledMessageStatus.FAILED, failureCode: SCHEDULE_ALREADY_SENT }),
          },
        });
      });
      return row === 'limit' ? row : { row, created: true };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const row = await this.prisma.scheduledMessage.findUnique({
        where: {
          authorId_clientMsgId: { authorId: data.authorId, clientMsgId: data.clientMsgId },
        },
      });
      // Deleted between the two statements: the key is free again, so this was not a retry.
      if (row === null) throw error;
      return { row, created: false };
    }
  }

  /** The author's scheduled message stored under `clientMsgId`, for a retried create. */
  findByKey(authorId: string, clientMsgId: string): Promise<ScheduledMessageRow | null> {
    return this.prisma.scheduledMessage.findUnique({
      where: { authorId_clientMsgId: { authorId, clientMsgId } },
    });
  }

  findOwn(id: string, authorId: string): Promise<ScheduledMessageRow | null> {
    return this.prisma.scheduledMessage.findFirst({ where: { id, authorId } });
  }

  /** The message if exactly this `version` was sent; null when it was not, or another one was. */
  findSent(id: string, version: number): Promise<ScheduledMessageRow | null> {
    return this.prisma.scheduledMessage.findFirst({
      where: { id, version, status: ScheduledMessageStatus.SENT },
    });
  }

  /** Whether exactly this `version` was failed with `failureCode`. */
  async isFailed(id: string, version: number, failureCode: string): Promise<boolean> {
    const where = { id, version, status: ScheduledMessageStatus.FAILED, failureCode };
    return (await this.prisma.scheduledMessage.count({ where })) > 0;
  }

  /** The author's unsent scheduled messages, soonest first. */
  listOwn(authorId: string, channelId?: string): Promise<ScheduledMessageRow[]> {
    return this.prisma.scheduledMessage.findMany({
      where: {
        authorId,
        status: { in: LISTED },
        ...(channelId === undefined ? {} : { channelId }),
      },
      orderBy: [{ sendAt: 'asc' }, { id: 'asc' }],
    });
  }

  /**
   * Edits the text and/or moves the time of the author's own pending or failed message. A move
   * puts a failed one back in the queue; a text-only edit leaves a failed one failed. The version
   * goes up either way, so the job queued for the old one does nothing. A move of one whose key
   * belongs to another message takes a new key; should the key be taken just now, the move is refused
   * rather than put in the queue under it (UL-1051).
   */
  async update(
    id: string,
    authorId: string,
    change: { body?: string; sendAt?: Date },
  ): Promise<{ row: ScheduledMessageRow; previousVersion: number } | ScheduledChangeRefusal> {
    const current = await this.findOwn(id, authorId);
    if (current === null) return 'not_found';
    const reschedule = change.sendAt !== undefined;
    const { count } = await this.prisma.scheduledMessage.updateMany({
      where: {
        id,
        authorId,
        version: current.version,
        status: { in: EDITABLE },
        ...(reschedule ? { failureCode: current.failureCode } : {}),
      },
      data: {
        ...(change.body === undefined ? {} : { body: change.body }),
        ...(reschedule
          ? {
              sendAt: change.sendAt,
              status: ScheduledMessageStatus.PENDING,
              failureCode: null,
              ...freeKey(current),
            }
          : {}),
        version: { increment: 1 },
      },
    });
    if (count === 0) return this.refusal(id, authorId);
    const row = await this.findOwn(id, authorId);
    if (row === null) return 'not_found';
    return { row, previousVersion: current.version };
  }

  /** Deletes the author's own pending or failed message. */
  async delete(
    id: string,
    authorId: string,
  ): Promise<ScheduledMessageRow | ScheduledChangeRefusal> {
    const current = await this.findOwn(id, authorId);
    if (current === null) return 'not_found';
    const { count } = await this.prisma.scheduledMessage.deleteMany({
      where: { id, authorId, status: { in: EDITABLE } },
    });
    if (count === 0) return this.refusal(id, authorId);
    return current;
  }

  /**
   * Claims a due message for the job queued for `version`. A retry of the same job, after a crash
   * mid-send or a transient error, finds it SENDING and claims it again: the send itself is
   * idempotent on `clientMsgId` and marks only the claimed version (`markSentIn`). Null when the
   * job is stale (edited, moved, deleted, sent). The row comes from the UPDATE itself, as in
   * `claimForSendNow`: a second read could return the version and text of a later claim (UL-590).
   */
  async claimForJob(id: string, version: number): Promise<ScheduledMessageRow | null> {
    const [row] = await this.prisma.scheduledMessage.updateManyAndReturn({
      where: {
        id,
        version,
        status: { in: [ScheduledMessageStatus.PENDING, ScheduledMessageStatus.SENDING] },
      },
      data: { status: ScheduledMessageStatus.SENDING },
    });
    return row ?? null;
  }

  /**
   * Claims the author's own pending or failed message for "send now". The version goes up, so the
   * job still queued for it does nothing when it fires. `sendAt` becomes `now`: the author asked
   * for it now, so if this send is abandoned the sweep takes it back as due now (not at the old
   * time, and not as expired because the old time is long past). The key is as in `update`.
   */
  async claimForSendNow(
    id: string,
    authorId: string,
    now: Date,
  ): Promise<{ row: ScheduledMessageRow; previous: ScheduledMessageRow } | ScheduledChangeRefusal> {
    const current = await this.findOwn(id, authorId);
    if (current === null) return 'not_found';
    const [row] = await this.prisma.scheduledMessage.updateManyAndReturn({
      where: {
        id,
        authorId,
        version: current.version,
        status: { in: EDITABLE },
        failureCode: current.failureCode,
      },
      data: {
        status: ScheduledMessageStatus.SENDING,
        sendAt: now,
        version: { increment: 1 },
        ...freeKey(current),
      },
    });
    if (row === undefined) return this.refusal(id, authorId);
    return { row, previous: current };
  }

  /**
   * Undoes a "send now" claim that did not send (the author is over the send limit): the status,
   * failure, time and version it had before, so its queued job, if it still has one, stays valid. Only
   * while it is still that claim; false when something else changed it meanwhile. A new key stays: the
   * old one is another message's.
   */
  async unclaimSendNow(
    claimed: { id: string; version: number },
    previous: {
      version: number;
      status: ScheduledMessageStatus;
      failureCode: string | null;
      sendAt: Date;
    },
  ): Promise<boolean> {
    const { count } = await this.prisma.scheduledMessage.updateMany({
      where: { id: claimed.id, version: claimed.version, status: ScheduledMessageStatus.SENDING },
      data: {
        status: previous.status,
        failureCode: previous.failureCode,
        sendAt: previous.sendAt,
        version: previous.version,
      },
    });
    return count === 1;
  }

  /**
   * Marks the claimed `version` sent. False when it changed nothing: that version is marked already
   * or is no longer this sender's (UL-590); `findSent` tells the two apart.
   */
  markSent(id: string, version: number, messageId: string): Promise<boolean> {
    return this.markSentWith(this.prisma, id, version, messageId);
  }

  /**
   * Marks the claimed version sent inside the transaction that has just inserted its message, or
   * throws `SendSupersededError`, which rolls the message back (UL-590). The conditional UPDATE is
   * the whole check: it locks the row, and after a wait Postgres tests the condition again. So an
   * edit, a delete, a release or another claim either came first, and nothing is published, or waits
   * and finds the row SENT. Lock order: the channel row (held by the insert), then this one; every
   * other writer of `scheduled_messages` locks only this one.
   */
  async markSentIn(
    tx: Prisma.TransactionClient,
    claimed: { id: string; version: number; authorId: string; clientMsgId: string },
  ): Promise<void> {
    const { authorId, clientMsgId } = claimed;
    const message = await tx.message.findUniqueOrThrow({
      where: { authorId_clientMsgId: { authorId, clientMsgId } },
      select: { id: true },
    });
    if (!(await this.markSentWith(tx, claimed.id, claimed.version, message.id))) {
      throw new SendSupersededError();
    }
  }

  private async markSentWith(
    client: Prisma.TransactionClient,
    id: string,
    version: number,
    messageId: string,
  ): Promise<boolean> {
    const { count } = await client.scheduledMessage.updateMany({
      where: { id, version, status: ScheduledMessageStatus.SENDING },
      data: { status: ScheduledMessageStatus.SENT, messageId, failureCode: null },
    });
    return count === 1;
  }

  /** Marks the claimed `version` failed; false when it is no longer this sender's (UL-590). */
  async markFailed(id: string, version: number, failureCode: string): Promise<boolean> {
    const { count } = await this.prisma.scheduledMessage.updateMany({
      where: { id, version, status: ScheduledMessageStatus.SENDING },
      data: { status: ScheduledMessageStatus.FAILED, failureCode },
    });
    return count === 1;
  }

  /** Pending messages already due: the sweep queues them again in case their job was lost. */
  findDue(now: Date, take: number): Promise<ScheduledMessageRow[]> {
    return this.prisma.scheduledMessage.findMany({
      where: { status: ScheduledMessageStatus.PENDING, sendAt: { lte: now } },
      orderBy: [{ sendAt: 'asc' }, { id: 'asc' }],
      take,
    });
  }

  /**
   * Messages stuck in SENDING since before `before`: the process that claimed them died, or
   * marking the outcome failed too. A live send keeps `updatedAt` fresh (every retry claims again),
   * so only an abandoned one gets this old.
   */
  findStaleSending(before: Date, take: number): Promise<ScheduledMessageRow[]> {
    return this.prisma.scheduledMessage.findMany({
      where: { status: ScheduledMessageStatus.SENDING, updatedAt: { lt: before } },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take,
    });
  }

  /**
   * Puts an abandoned SENDING message back to PENDING under a new version, so the job that
   * abandoned it (if it ever runs again) does nothing and the new one sends it. A sender that only
   * froze and wakes up later is fenced by the same version: its insert rolls back (`markSentIn`), and
   * if it had committed first, the message's `clientMsgId` finds that one. Null when it is
   * no longer that stale version (it moved on meanwhile), and also when it was changed again right
   * after the release (an edit or move wrote a newer version): that version is queued by the
   * change itself, for its own time, and is not this release's to send.
   */
  async releaseStale(
    id: string,
    version: number,
    before: Date,
  ): Promise<ScheduledMessageRow | null> {
    const { count } = await this.prisma.scheduledMessage.updateMany({
      where: { id, version, status: ScheduledMessageStatus.SENDING, updatedAt: { lt: before } },
      data: { status: ScheduledMessageStatus.PENDING, version: { increment: 1 } },
    });
    if (count === 0) return null;
    return this.prisma.scheduledMessage.findFirst({
      where: { id, version: version + 1, status: ScheduledMessageStatus.PENDING },
    });
  }

  /** After a refused conditional change or a lost claim: gone, or taken by a send meanwhile. */
  async refusal(id: string, authorId: string): Promise<ScheduledChangeRefusal> {
    const row = await this.findOwn(id, authorId);
    if (row === null || row.status === ScheduledMessageStatus.SENT) return 'not_found';
    // FAILED or PENDING again: edited concurrently. The author sees it as "being changed".
    return 'sending';
  }
}

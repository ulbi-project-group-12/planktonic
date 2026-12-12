import { Injectable } from '@nestjs/common';
import type { MessageReaction } from '@app/contracts';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/** The message a reaction targets: enough to tell "no such message here" from a tombstone. */
export interface ReactionTargetRow {
  id: string;
  channelId: string;
  /** Set on a thread reply (UL-242), which takes no reactions yet. */
  parentId: string | null;
  deletedAt: Date | null;
}

interface SummaryRow {
  messageId: string;
  emoji: string;
  count: number;
  mine: boolean;
}

/** The only place that talks to the database for reactions (STACK §3.1). */
@Injectable()
export class ReactionsRepository {
  constructor(private readonly prisma: PrismaService) {}

  findMessage(messageId: string): Promise<ReactionTargetRow | null> {
    return this.prisma.message.findUnique({
      where: { id: messageId },
      select: { id: true, channelId: true, parentId: true, deletedAt: true },
    });
  }

  /**
   * Puts the reaction, idempotently: `INSERT ... ON CONFLICT DO NOTHING` on the primary key
   * `(message_id, user_id, emoji)`. A double click, a retry or two parallel requests all end with
   * one row and no error — the database decides, not a "check, then insert" that races.
   * `unchanged` when the reaction was already there, so only a real change is announced (UL-247).
   */
  async add(
    messageId: string,
    userId: string,
    emoji: string,
  ): Promise<'added' | 'unchanged' | 'missing'> {
    try {
      const { count } = await this.prisma.reaction.createMany({
        data: [{ messageId, userId, emoji }],
        skipDuplicates: true,
      });
      return count === 1 ? 'added' : 'unchanged';
    } catch (error) {
      // The message row went away between the service's check and the insert (P2003: the
      // foreign key): the same answer as a message that was never there.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
        return 'missing';
      }
      throw error;
    }
  }

  /**
   * Takes the reaction back; removing one that is not there is a no-op, not an error. Returns
   * whether a row was removed, so only a real change is announced (UL-247).
   */
  async remove(messageId: string, userId: string, emoji: string): Promise<boolean> {
    const { count } = await this.prisma.reaction.deleteMany({
      where: { messageId, userId, emoji },
    });
    return count > 0;
  }

  /**
   * The chips of every given message as `userId` sees them, in one query for the whole page (no
   * query per message): `GROUP BY message_id, emoji` with the count and whether `userId` is among
   * the reactors. Chips come in the order their emoji was first put; ties by the emoji itself.
   */
  async summarize(messageIds: string[], userId: string): Promise<Map<string, MessageReaction[]>> {
    const byMessage = new Map<string, MessageReaction[]>();
    if (messageIds.length === 0) return byMessage;
    const rows = await this.prisma.$queryRaw<SummaryRow[]>`
      SELECT message_id AS "messageId",
             emoji,
             count(*)::int AS count,
             bool_or(user_id = ${userId}::uuid) AS mine
        FROM reactions
       WHERE message_id = ANY(${messageIds}::uuid[])
       GROUP BY message_id, emoji
       ORDER BY message_id, min(created_at), emoji`;
    for (const { messageId, emoji, count, mine } of rows) {
      const chips = byMessage.get(messageId) ?? [];
      chips.push({ emoji, count, mine });
      byMessage.set(messageId, chips);
    }
    return byMessage;
  }
}

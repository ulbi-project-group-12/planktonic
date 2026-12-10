import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';

/**
 * The upsert behind every read mark (UL-229, ADR-0003 "How seq works" §4): moves the caller's
 * pointer in the channel to `seq`, never back. `GREATEST` makes concurrent marks commutative, so
 * two marks with 50 and 40 leave 50 in either order. `last_read_at` changes only when the pointer
 * moves. `seq` is a SQL expression so callers can clamp it to the channel's `last_seq`.
 */
function upsertReadPointer(userId: string, channelId: string, seq: Prisma.Sql) {
  return Prisma.sql`
    INSERT INTO channel_read_states AS rs (user_id, channel_id, last_read_seq, last_read_at)
    VALUES (${userId}::uuid, ${channelId}::uuid, ${seq}, now())
    ON CONFLICT (user_id, channel_id) DO UPDATE SET
      last_read_seq = GREATEST(rs.last_read_seq, EXCLUDED.last_read_seq),
      last_read_at = CASE
        WHEN EXCLUDED.last_read_seq > rs.last_read_seq THEN EXCLUDED.last_read_at
        ELSE rs.last_read_at
      END`;
}

/**
 * Moves the author's own pointer to the `seq` of the message they just sent, inside the send
 * transaction: a person's own message is never unread to them, and the mark commits or rolls back
 * with the message.
 */
export async function markOwnMessageRead(
  tx: Prisma.TransactionClient,
  userId: string,
  channelId: string,
  seq: bigint,
): Promise<void> {
  await tx.$executeRaw(upsertReadPointer(userId, channelId, Prisma.sql`${seq}::bigint`));
}

/** Prisma access for read marks (STACK §3.1). */
@Injectable()
export class ReadStateRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * `POST /channels/:id/read`: the same upsert, with `seq` clamped to the channel's `last_seq` so
   * a client cannot read ahead of messages that do not exist yet. Returns the stored pointer and
   * the unread count against the `last_seq` read in the same statement, or `undefined` when the
   * channel does not exist.
   */
  async markRead(
    userId: string,
    channelId: string,
    seq: bigint,
  ): Promise<{ lastReadSeq: bigint; unreadCount: bigint } | undefined> {
    const clamped = Prisma.sql`LEAST(${seq}::bigint, (SELECT last_seq FROM channels WHERE id = ${channelId}::uuid))`;
    const rows = await this.prisma.$queryRaw<{ last_read_seq: bigint; unread_count: bigint }[]>`
      WITH marked AS (${upsertReadPointer(userId, channelId, clamped)} RETURNING rs.last_read_seq)
      SELECT marked.last_read_seq, GREATEST(c.last_seq - marked.last_read_seq, 0) AS unread_count
      FROM marked, channels c
      WHERE c.id = ${channelId}::uuid`;
    const row = rows[0];
    return row && { lastReadSeq: row.last_read_seq, unreadCount: row.unread_count };
  }
}

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';

/** The largest value a `bigint` column holds: a mark past it is clamped like any other. */
const MAX_SEQ = 9_223_372_036_854_775_807n;

/**
 * The upsert behind every read mark (UL-229, ADR-0003 "How seq works" §4): moves the caller's
 * pointer to the seq the `source` row gives, never back. `source` is a `SELECT` of
 * `(user_id, channel_id, last_read_seq)`; no row means no write. `GREATEST` makes concurrent marks
 * commutative, so two marks with 50 and 40 leave 50 in either order. `last_read_at` changes only
 * when the pointer moves.
 */
function upsertReadPointer(source: Prisma.Sql) {
  return Prisma.sql`
    INSERT INTO channel_read_states AS rs (user_id, channel_id, last_read_seq, last_read_at)
    SELECT src.user_id, src.channel_id, src.last_read_seq, now()
    FROM (${source}) AS src (user_id, channel_id, last_read_seq)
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
  await tx.$executeRaw(
    upsertReadPointer(Prisma.sql`SELECT ${userId}::uuid, ${channelId}::uuid, ${seq}::bigint`),
  );
}

/** Prisma access for read marks (STACK §3.1). */
@Injectable()
export class ReadStateRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * `POST /channels/:id/read`: the same upsert, with `seq` clamped to the channel's `last_seq` so
   * a client cannot read ahead of messages that do not exist yet. Returns the stored pointer and
   * the unread count against the `last_seq` read in the same statement, with the unread mentions
   * left above the stored pointer (UL-236), or `undefined` when the channel does not exist.
   */
  async markRead(
    userId: string,
    channelId: string,
    seq: bigint,
  ): Promise<{ lastReadSeq: bigint; unreadCount: bigint; mentionCount: bigint } | undefined> {
    // The channel row drives the insert: a channel deleted after the access check writes nothing.
    const source = Prisma.sql`
      SELECT ${userId}::uuid, c.id, LEAST(${seq > MAX_SEQ ? MAX_SEQ : seq}::bigint, c.last_seq)
      FROM channels c
      WHERE c.id = ${channelId}::uuid`;
    const rows = await this.prisma.$queryRaw<
      { last_read_seq: bigint; unread_count: bigint; mention_count: bigint }[]
    >`
      WITH marked AS (${upsertReadPointer(source)} RETURNING rs.last_read_seq)
      SELECT marked.last_read_seq, GREATEST(c.last_seq - marked.last_read_seq, 0) AS unread_count,
        (
          SELECT count(*) FROM mentions m
          WHERE m.user_id = ${userId}::uuid AND m.channel_id = c.id
            AND m.seq > marked.last_read_seq
        ) AS mention_count
      FROM marked, channels c
      WHERE c.id = ${channelId}::uuid`;
    const row = rows[0];
    return (
      row && {
        lastReadSeq: row.last_read_seq,
        unreadCount: row.unread_count,
        mentionCount: row.mention_count,
      }
    );
  }
}

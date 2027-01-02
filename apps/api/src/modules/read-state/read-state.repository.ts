import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';

/** The largest value a `bigint` column holds: a mark past it is clamped like any other. */
const MAX_SEQ = 9_223_372_036_854_775_807n;

/**
 * The upsert behind an explicit read mark (UL-229, ADR-0003 "How seq works" §4): moves the caller's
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
 * The one rule of what is a person's own and so never unread to them: what they wrote. A pull request
 * message is not (UL-1044): nobody wrote it, `author_id` is a stand-in (UL-330), and to that person it
 * is as new as to every other reader. `message` (a table alias) and `userId` are SQL of the caller's
 * query. The unread counts and the pointer moved by a send have to agree, so all of them ask here.
 */
export function isOwnForUnread(message: Prisma.Sql, userId: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(${message}.author_id = ${userId} AND ${message}.kind <> 'GITHUB')`;
}

/**
 * The exact foreign unread count: seq positions above `readSeq`, less `userId`'s own rows there
 * (`isOwnForUnread`).
 * `channel`, `lastSeq` and `readSeq` are column expressions of the caller's query
 * (`Prisma.raw`, as in AccessRepository):
 * SQL has no way to parametrize identifiers. `seq` is gapless, so the number of positions above the
 * pointer minus these own rows is the exact foreign unread count, with no display cap; a
 * soft-deleted foreign message still holds its position, exactly as it did in the old arithmetic.
 * The cost is one `(channel_id, author_id, seq)` index range, proportional to the caller's own
 * rows in the unread span rather than to every row of the span or the channel (UL-787). For the
 * stand-in of pull request messages that range also holds the unread ones of those.
 */
export function unreadCountExcludingOwn(
  userId: string,
  channel: Prisma.Sql,
  lastSeq: Prisma.Sql,
  readSeq: Prisma.Sql,
): Prisma.Sql {
  return Prisma.sql`GREATEST(${lastSeq} - ${readSeq} - (
    SELECT count(*) FROM messages om
    WHERE om.channel_id = ${channel}
      AND ${isOwnForUnread(Prisma.raw('om'), Prisma.sql`${userId}::uuid`)}
      AND om.seq > ${readSeq}
  ), 0)`;
}

/**
 * Moves the author's own pointer to the `seq` of the message they just sent when nothing foreign is
 * unread in between, inside the send transaction. The pointer stays before a foreign unread message
 * instead: sending must not mark that message read (UL-787). Without a read-state row the pointer
 * is the new seq unconditionally, so a first message in a channel with history still starts the
 * caller there rather than turning the whole history unread.
 *
 * The condition stands in `DO UPDATE … WHERE`, not in the inserted values: there `rs` is the row as
 * it is once locked, so a first explicit mark that commits while this insert waits for it is judged
 * too, and what that mark left unread stays unread (UL-895). A false condition writes nothing. The
 * messages are read in the statement's snapshot, which has every earlier seq of the channel: the
 * send holds the channel row.
 *
 * The interval is open at the new seq: the row just inserted is the author's own. `NOT EXISTS`
 * walks `(channel_id, seq)` upward from the pointer only to the first foreign row; a soft-deleted
 * one still blocks the move, as it still would in the unread count. With no foreign row the walk is
 * normally empty, because the previous own send already moved the pointer to its seq.
 */
export async function markOwnMessageRead(
  tx: Prisma.TransactionClient,
  userId: string,
  channelId: string,
  seq: bigint,
): Promise<void> {
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO channel_read_states AS rs (user_id, channel_id, last_read_seq, last_read_at)
    VALUES (${userId}::uuid, ${channelId}::uuid, ${seq}::bigint, now())
    ON CONFLICT (user_id, channel_id) DO UPDATE SET
      last_read_seq = EXCLUDED.last_read_seq,
      last_read_at = EXCLUDED.last_read_at
    WHERE EXCLUDED.last_read_seq > rs.last_read_seq
      AND NOT EXISTS (
        SELECT 1 FROM messages fm
        WHERE fm.channel_id = rs.channel_id
          AND NOT ${isOwnForUnread(Prisma.raw('fm'), Prisma.raw('rs.user_id'))}
          AND fm.seq > rs.last_read_seq
          AND fm.seq < EXCLUDED.last_read_seq
      )`);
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
      SELECT marked.last_read_seq,
        ${unreadCountExcludingOwn(
          userId,
          Prisma.raw('c.id'),
          Prisma.raw('c.last_seq'),
          Prisma.raw('marked.last_read_seq'),
        )} AS unread_count,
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

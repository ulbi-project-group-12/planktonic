import { Injectable } from '@nestjs/common';
import { type ChannelType, Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/** One found message with what a result row shows: its channel and author. */
export interface MessageHitRow {
  id: string;
  seq: bigint;
  channel_id: string;
  channel_name: string | null;
  channel_type: ChannelType;
  project_key: string | null;
  author_id: string;
  author_name: string;
  body_text: string;
  created_at: Date;
  edited_at: Date | null;
  /** `ts_rank_cd` of the hit, a Postgres `real`: also the first half of the page keyset. */
  rank: number;
}

/** Where the previous page ended: its last hit's rank and id. */
export interface SearchKeyset {
  rank: number;
  id: string;
}

export interface MessageSearch {
  /**
   * The channels the caller may read, from `AccessService.listReadableChannelIds` (ADR-0002 §4).
   * The only access input: nothing outside this list can match, whatever else the query says.
   */
  readableChannelIds: string[];
  /** The user's text, verbatim: `websearch_to_tsquery` parses any input without failing. */
  text: string;
  after: SearchKeyset | null;
  take: number;
}

/**
 * Full-text search over messages (STACK §6). Raw SQL, because Prisma's own `search` filter calls
 * `to_tsvector` without a configuration and never uses the GIN index (prisma/orm#23627).
 */
@Injectable()
export class SearchRepository {
  constructor(private readonly prisma: PrismaService) {}

  findWorkspaceBySlug(slug: string) {
    return this.prisma.workspace.findUnique({ where: { slug }, select: { id: true } });
  }

  /**
   * Messages matching `text`, best first (`ts_rank_cd`, ties newest first by the UUIDv7 id), at
   * most `take` of them, after the keyset `after`.
   *
   * The access conditions come first and are not optional: the channel must be one of
   * `readableChannelIds`, and a soft-deleted message never matches (its `body_text`, and so its
   * vector, is empty anyway). Only then the text condition and the ranking. The filters of UL-364
   * narrow the same `WHERE`; the trigram fallback of UL-367 must repeat its first two lines.
   *
   * `websearch_to_tsquery('russian', …)` repeats the configuration of the generated
   * `search_tsv` column (migration 20261210120000_message_search_tsv), so the GIN index serves the
   * `@@`. A query of stop words only gives an empty tsquery, which matches nothing: an empty page,
   * not an error.
   */
  async searchMessages({
    readableChannelIds,
    text,
    after,
    take,
  }: MessageSearch): Promise<MessageHitRow[]> {
    if (readableChannelIds.length === 0) return [];
    const afterKeyset =
      after === null
        ? Prisma.empty
        : Prisma.sql`AND (hit.rank, hit.id) < (${after.rank}::real, ${after.id}::uuid)`;
    return this.prisma.$queryRaw<MessageHitRow[]>`
      WITH query AS (SELECT websearch_to_tsquery('russian', ${text}) AS tsquery),
      hit AS (
        SELECT m.id, m.seq, m.channel_id, m.author_id, m.body_text, m.created_at, m.edited_at,
               ts_rank_cd(m.search_tsv, query.tsquery) AS rank
        FROM messages m, query
        WHERE m.channel_id = ANY(${readableChannelIds}::uuid[])
          AND m.deleted_at IS NULL
          AND m.search_tsv @@ query.tsquery
      )
      SELECT hit.id, hit.seq, hit.channel_id, c.name AS channel_name, c.type AS channel_type,
             p.key AS project_key, hit.author_id, u.name AS author_name, hit.body_text,
             hit.created_at, hit.edited_at, hit.rank
      FROM hit
      JOIN channels c ON c.id = hit.channel_id
      LEFT JOIN projects p ON p.id = c.project_id
      JOIN users u ON u.id = hit.author_id
      WHERE TRUE ${afterKeyset}
      ORDER BY hit.rank DESC, hit.id DESC
      LIMIT ${take}`;
  }
}

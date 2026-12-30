import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import type { AiChunkSource } from '../../../generated/prisma/enums.js';

/** How many chunks a search returns (STACK §7.3). */
export const AI_RETRIEVAL_LIMIT = 30;

/**
 * The constant of reciprocal rank fusion: a chunk scores 1 / (AI_RRF_K + its place) in each branch
 * that found it. The usual first value: UL-400's set of questions can tell a better one.
 */
export const AI_RRF_K = 60;

/**
 * A found chunk: where its text lives, never the text itself. A message may be edited or deleted
 * after the query, and names in `content` can be old (UL-389), so whoever needs the text reads the
 * live rows by id, with their own access filter. `messageIds` may name a message deleted since.
 */
export interface AiRetrievalHit {
  chunkId: string;
  sourceType: AiChunkSource;
  sourceId: string;
  windowSeq: bigint;
  part: number;
  channelId: string | null;
  projectId: string | null;
  messageIds: string[];
  /**
   * Cosine distance to the question: 0 is the same direction, 2 the opposite one. Null when only the
   * text branch found the chunk: it is not among the nearest, how far it is was not asked.
   */
  distance: number | null;
  /** The text branch found it: it holds a word of the question. */
  matchesText: boolean;
  /** Its places in the branches, fused: the higher, the better. Compares hits of one search only. */
  score: number;
}

/** What a reader may see right now, from `AccessService`. Never stored. */
export interface AiReadableScope {
  channelIds: readonly string[];
  /** Projects whose content the reader may read: opens only the chunks without a channel. */
  projectIds: readonly string[];
}

export interface AiChunkSearch extends AiReadableScope {
  workspaceId: string;
  /** `AiEmbedder.model`, the endpoint included: others' vectors cannot be compared. */
  model: string;
}

export interface AiVectorSearch extends AiChunkSearch {
  vector: readonly number[];
}

export interface AiTextSearch extends AiChunkSearch {
  /** The question as its author wrote it: data for a parameter, no query syntax. */
  text: string;
}

interface HitRow {
  id: string;
  source_type: AiChunkSource;
  source_id: string;
  window_seq: bigint;
  part: number;
  channel_id: string | null;
  project_id: string | null;
  message_ids: string[];
  distance: number | null;
  matches_text: boolean;
  score: number;
}

/** What a hit is made of. Never `content`, see {@link AiRetrievalHit}. */
const POINTERS = Prisma.sql`id, source_type, source_id, window_seq, part, channel_id, project_id, message_ids`;

/**
 * The rule of {@link AiRetrievalRepository.accessible} for a hit already found: a chunk of a
 * channel is for the readers of that channel only, whatever project it names; a project opens only
 * a chunk without a channel. Change both together: the integration spec compares them.
 */
export function isReadableHit(
  hit: Pick<AiRetrievalHit, 'channelId' | 'projectId'>,
  { channelIds, projectIds }: AiReadableScope,
): boolean {
  if (hit.channelId !== null) return channelIds.includes(hit.channelId);
  return hit.projectId !== null && projectIds.includes(hit.projectId);
}

/** The only reads of `ai_chunks` on behalf of a user (UL-393, UL-394). */
@Injectable()
export class AiRetrievalRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The AI_RETRIEVAL_LIMIT readable chunks nearest to `vector`, nearest first. */
  async findNearest(search: AiVectorSearch): Promise<AiRetrievalHit[]> {
    return this.find([this.nearest(search.vector, this.accessible(search))]);
  }

  /** The AI_RETRIEVAL_LIMIT readable chunks that hold most of the words of `text`, best first. */
  async findByText(search: AiTextSearch): Promise<AiRetrievalHit[]> {
    return this.find([this.matching(search.text, this.accessible(search))]);
  }

  /**
   * The best of both branches (UL-394): the vector one finds the same thought in other words, the
   * text one an exact word such as a task key or the name of a library.
   */
  async findHybrid(search: AiVectorSearch & AiTextSearch): Promise<AiRetrievalHit[]> {
    const accessible = this.accessible(search);
    return this.find([
      this.nearest(search.vector, accessible),
      this.matching(search.text, accessible),
    ]);
  }

  /**
   * The access part of every search over `ai_chunks`, written once: each branch starts its `WHERE`
   * with it. A private channel's chunk names its project too, so `project_id` counts only where
   * `channel_id` is null. An empty list matches nothing. The workspace is not the access rule but a
   * second wall, and it has an index.
   */
  private accessible({ workspaceId, model, channelIds, projectIds }: AiChunkSearch): Prisma.Sql {
    return Prisma.sql`workspace_id = ${workspaceId}::uuid
      AND model = ${model}
      AND (channel_id = ANY(${[...channelIds]}::uuid[])
           OR (channel_id IS NULL AND project_id = ANY(${[...projectIds]}::uuid[])))`;
  }

  /**
   * The vector branch: an exact scan of the rows the filter leaves, so nothing is dropped after its
   * `LIMIT`.
   */
  private nearest(vector: readonly number[], accessible: Prisma.Sql): Prisma.Sql {
    // The column is float4: 1e39 is finite here and infinite there.
    if (!vector.every((value) => Number.isFinite(Math.fround(value)))) {
      throw new RangeError('A search vector takes finite float4 numbers only');
    }
    return Prisma.sql`
      SELECT ${POINTERS}, distance, false AS matches_text,
             row_number() OVER (ORDER BY distance, id) AS place
      FROM (
        SELECT ${POINTERS}, embedding <=> ${`[${vector.join(',')}]`}::vector AS distance
        FROM ai_chunks
        WHERE ${accessible}
        ORDER BY distance, id
        LIMIT ${AI_RETRIEVAL_LIMIT}
      ) near`;
  }

  /**
   * The text branch. Any word of the question is enough: with the `&` that `plainto_tsquery` puts
   * between them a whole question matches nothing. Its output is normalized words in quotes, none
   * with a space inside, so the replacement changes operators only and the text stays data. A
   * question of stop words gives an empty query, which matches nothing.
   *
   * `ts_rank`, not the `ts_rank_cd` of the message search: with "or" it prefers a chunk with more of
   * the words to one that repeats a single word. It also looks each word up once, while the other
   * tries the whole query at every position, too much for a question of hundreds of words.
   */
  private matching(text: string, accessible: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`
      SELECT ${POINTERS}, NULL::float8 AS distance, true AS matches_text,
             row_number() OVER (ORDER BY text_rank DESC, id) AS place
      FROM (
        SELECT ${POINTERS}, ts_rank(search_tsv, words.query) AS text_rank
        FROM ai_chunks, (
          SELECT replace(plainto_tsquery('russian'::regconfig, ${text}::text)::text,
                         ' & ', ' | ')::tsquery AS query
        ) words
        WHERE ${accessible}
          AND search_tsv @@ words.query
        ORDER BY text_rank DESC, id
        LIMIT ${AI_RETRIEVAL_LIMIT}
      ) matched`;
  }

  /**
   * Fuses the branches by the places of their hits, as a distance and a text rank cannot be added
   * up. It works on what the branches returned and never goes back to `ai_chunks`: that would be a
   * read without the access rule.
   */
  private async find(branches: Prisma.Sql[]): Promise<AiRetrievalHit[]> {
    const rows = await this.prisma.$queryRaw<HitRow[]>`
      SELECT ${POINTERS}, min(distance) AS distance, bool_or(matches_text) AS matches_text,
             sum(1.0 / (${AI_RRF_K}::int + place))::float8 AS score
      FROM (${Prisma.join(branches, ' UNION ALL ')}) hit
      GROUP BY ${POINTERS}
      ORDER BY score DESC, id
      LIMIT ${AI_RETRIEVAL_LIMIT}
    `;
    return rows.map((row) => ({
      chunkId: row.id,
      sourceType: row.source_type,
      sourceId: row.source_id,
      windowSeq: row.window_seq,
      part: row.part,
      channelId: row.channel_id,
      projectId: row.project_id,
      messageIds: row.message_ids,
      distance: row.distance,
      matchesText: row.matches_text,
      score: row.score,
    }));
  }
}

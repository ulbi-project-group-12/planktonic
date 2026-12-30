import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { isQueryTimeout } from '../../../core/prisma/query-limits.js';
import { Prisma } from '../../../generated/prisma/client.js';
import type { AiChunkSource } from '../../../generated/prisma/enums.js';
import { AiSearchTimeoutError } from '../ai-errors.js';

/** How many chunks a search returns (STACK §7.3). */
export const AI_RETRIEVAL_LIMIT = 30;

/**
 * The constant of reciprocal rank fusion: a chunk scores 1 / (AI_RRF_K + its place) in each branch
 * that found it. The usual first value: UL-400's set of questions can tell a better one.
 */
export const AI_RRF_K = 60;

/**
 * The first hits of each branch come before all others, six chunks at most: by the fused score alone
 * a chunk that one branch found can stand behind 29 that both found, too far down for a prompt.
 */
export const AI_LEADING_HITS = 3;

/**
 * The text branch looks for this many different words of a question at most: every matching row is
 * compared with each of them. Of a longer question it keeps those with a digit (task keys, versions),
 * then the longest, as the common words of a language are short.
 */
export const AI_TEXT_MAX_WORDS = 50;

/**
 * The time one search may take in the database (UL-1082), both branches together: they are one
 * statement. The worst case measured over 50,000 readable chunks (`ai-search:measure`) is 3.2 s:
 * chunks of ~3,700 characters, four long questions at once, GitHub runner, not the server. The time
 * grows with the rows that match.
 */
export const AI_SEARCH_TIMEOUT_MS = 5000;

/** DI token of the limit. Nothing provides it: a test builds the repository with its own. */
export const AI_SEARCH_TIMEOUT_TOKEN = Symbol('AI_SEARCH_TIMEOUT_MS');

/** Prisma's own limit of the transaction is only a backstop, so it ends this much later. */
const BACKSTOP_MS = 1000;

/** How long a search waits for a connection: what every other query of the app waits. */
const CONNECTION_WAIT_MS = 5000;

/**
 * A found chunk: where its text lives, never the text itself. A message may be edited or deleted
 * after the query, and names in `content` can be old (UL-389), so whoever needs the text reads the
 * live rows by id, with their own access filter. `messageIds` may name a message deleted since.
 */
export interface AiRetrievalHit {
  chunkId: string;
  sourceType: AiChunkSource;
  sourceId: string;
  /** A place inside the source: the first `seq` of a channel window, the first reply of a thread's block. */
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
  /**
   * Its places in the branches, fused: the higher, the better. Orders the hits of one search, after
   * those that lead a branch ({@link AI_LEADING_HITS}).
   */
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
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(AI_SEARCH_TIMEOUT_TOKEN)
    private readonly timeoutMs: number = AI_SEARCH_TIMEOUT_MS,
  ) {}

  /** The AI_RETRIEVAL_LIMIT readable chunks nearest to `vector`, nearest first. */
  async findNearest(search: AiVectorSearch): Promise<AiRetrievalHit[]> {
    return this.find([this.nearest(search.vector, this.accessible(search))]);
  }

  /** The AI_RETRIEVAL_LIMIT readable chunks that hold the rarest words of `text`, best first. */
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
   * The text branch. Any word of the question is enough: with "and" a whole question matches nothing.
   * The words are lexemes that `array_to_tsvector` quotes, so the text stays data. A question of stop
   * words has none, and matches nothing.
   *
   * A chunk scores the sum of the weights of the words it holds, and a word weighs the more, the fewer
   * rows hold it (the inverse document frequency of BM25). So the one chunk with a task key comes
   * before many with "status" and "release", and a word that all of them hold weighs next to nothing.
   * `PLAT-123` is two words here, `plat` and `-123`: another key of the project shares the first only.
   *
   * The rows are counted in `matched`, the only read of the table: a count over rows the reader may
   * not read would show in the order. `held` is the row's vector cut down to the words of the question,
   * made in one pass (`OFFSET 0` keeps the planner from computing it again for `words`). The weights
   * are looked up row by row, at most AI_TEXT_MAX_WORDS of them, and `matched` is never joined to
   * itself: the planner cannot tell how many rows match, and could take a nested loop over all pairs.
   * They are `numeric`, so that the same words give the same sum and `ts_rank` decides.
   */
  private matching(text: string, accessible: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`
      SELECT ${POINTERS}, NULL::float8 AS distance, true AS matches_text,
             row_number() OVER (ORDER BY rarity DESC, text_rank DESC, id) AS place
      FROM (
        WITH asked AS MATERIALIZED (
          SELECT array_agg(lexeme) AS lexemes,
                 string_agg(array_to_tsvector(ARRAY[lexeme])::text, ' | ')::tsquery AS query
          FROM (
            SELECT lexeme
            FROM unnest(tsvector_to_array(to_tsvector('russian'::regconfig, ${text}::text))) AS lexeme
            ORDER BY (lexeme ~ '[0-9]') DESC, length(lexeme) DESC, lexeme
            LIMIT ${AI_TEXT_MAX_WORDS}
          ) kept
        ),
        matched AS MATERIALIZED (
          SELECT ${POINTERS}, held, tsvector_to_array(held) AS words
          FROM (
            SELECT ${POINTERS},
                   ts_filter(setweight(search_tsv, 'A'::"char", asked.lexemes), '{a}'::"char"[]) AS held
            FROM ai_chunks, asked
            WHERE ${accessible}
              AND search_tsv @@ asked.query
            OFFSET 0
          ) readable
        ),
        weights AS MATERIALIZED (
          SELECT word, round(ln(1 + (total - holding + 0.5) / (holding + 0.5)), 9) AS weight
          FROM (
            SELECT word, count(*) AS holding
            FROM matched, unnest(words) AS word
            GROUP BY word
          ) counted, (SELECT count(*) AS total FROM matched) everything
        )
        SELECT ${POINTERS}, ts_rank(held, asked.query) AS text_rank,
               (SELECT sum(weight) FROM weights WHERE word = ANY(matched.words)) AS rarity
        FROM matched, asked
        ORDER BY rarity DESC, text_rank DESC, id
        LIMIT ${AI_RETRIEVAL_LIMIT}
      ) best`;
  }

  /**
   * Fuses the branches by the places of their hits, as a distance and a text rank cannot be
   * added up. It works on what the branches returned and never goes back to `ai_chunks`: that
   * would be a read without the access rule. The first AI_LEADING_HITS of either branch lead;
   * among them and among the rest the score decides, and of equal scores a match by words goes
   * first.
   *
   * Postgres cuts the statement off after the time limit and the transaction is rolled back, so the
   * connection goes back at once and without the limit. It is one statement: a slow branch ends the
   * whole search, never with the hits of the other (`AiSearchTimeoutError`).
   */
  private async find(branches: Prisma.Sql[]): Promise<AiRetrievalHit[]> {
    const query = Prisma.sql`
      SELECT ${POINTERS}, min(distance) AS distance, bool_or(matches_text) AS matches_text,
             sum(1.0 / (${AI_RRF_K}::int + place))::float8 AS score
      FROM (${Prisma.join(branches, ' UNION ALL ')}) hit
      GROUP BY ${POINTERS}
      ORDER BY (min(place) <= ${AI_LEADING_HITS}::int) DESC, score DESC, matches_text DESC, id
      LIMIT ${AI_RETRIEVAL_LIMIT}
    `;
    const rows = await this.bounded<HitRow[]>(query);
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

  /** Runs `query` under the time limit, which is local to its transaction. */
  private async bounded<T>(query: Prisma.Sql): Promise<T> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(this.timeoutMs)}, true)`;
          return tx.$queryRaw<T>(query);
        },
        { maxWait: CONNECTION_WAIT_MS, timeout: this.timeoutMs + BACKSTOP_MS },
      );
    } catch (error) {
      // A new error without `cause`: the query's parameters hold the question.
      if (isQueryTimeout(error)) throw new AiSearchTimeoutError();
      throw error;
    }
  }
}

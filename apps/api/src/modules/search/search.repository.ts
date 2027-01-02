import { Inject, Injectable } from '@nestjs/common';
import { type ChannelType, Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { isPoolWaitTimeout, isQueryTimeout } from '../../core/prisma/query-limits.js';
import { SEARCH_LIMITS_TOKEN, type SearchLimits } from '../../core/prisma/search-limits.js';
import { SearchPrismaService } from '../../core/prisma/search-prisma.service.js';
import { findMentionNames } from '../messages/mention-names.repository.js';
import { type SearchBudget, SearchBusyError, SearchTimeoutError } from './search-budget.js';

/** One found message with what a result row shows: its channel and author. */

/**
 * `word_similarity` a fallback hit needs (UL-367), as text for `set_config`. Below the 0.6
 * default so a letter dropped inside a short word is still found; lower pulls in noise.
 */
export const WORD_SIMILARITY_THRESHOLD = '0.5';

export interface MessageHitRow {
  id: string;
  /** `null` for a thread reply. */
  seq: bigint | null;
  /** The root of a reply's thread; `null` for a channel message. */
  parent_id: string | null;
  channel_id: string;
  channel_name: string | null;
  channel_type: ChannelType;
  project_key: string | null;
  author_id: string;
  author_name: string;
  /** The Markdown as typed: where the mention tokens still are (UL-846). */
  body: string;
  body_text: string;
  created_at: Date;
  edited_at: Date | null;
  /** `ts_rank_cd` of the hit, a Postgres `real`: also the first half of the page keyset. */
  rank: number;
  /**
   * `body_text` with the matched words between `HIGHLIGHT_START` and `HIGHLIGHT_STOP`, cut to the
   * fragments around them when the text is long (UL-365); `null` for the trigram branch, which
   * has no tsquery to highlight with.
   */
  headline: string | null;
}

/**
 * Markers `ts_headline` puts around a matched word (UL-365): ASCII control characters, removed
 * from the text before highlighting, so they cannot come from a message. The service splits the
 * headline on them into plain-text fragments: no HTML is ever built from message text.
 */
export const HIGHLIGHT_START = '\u0002';
export const HIGHLIGHT_STOP = '\u0003';

/** A text up to this many characters is shown whole, longer ones as fragments around matches. */
const HEADLINE_WHOLE_MAX = 280;

const HEADLINE_MARKERS = `StartSel="${HIGHLIGHT_START}", StopSel="${HIGHLIGHT_STOP}"`;
const HEADLINE_WHOLE = `HighlightAll=true, ${HEADLINE_MARKERS}`;
const HEADLINE_FRAGMENTS = `MaxFragments=2, MaxWords=30, MinWords=12, ShortWord=2, FragmentDelimiter=" … ", ${HEADLINE_MARKERS}`;

/**
 * `<` and `>` travel through `ts_headline` as two other control characters: when it cuts fragments
 * it takes `<…>` for an XML tag and drops it, from the message and from a name alike (UL-846).
 */
const ANGLE_BRACKETS = '<>';
const ANGLE_STAND_INS = '\u0004\u0005';

/**
 * `text` with the words `query` matches between the highlight markers, whole when short and cut to
 * fragments when long.
 */
function headlineOf(text: Prisma.Sql, query: string): Prisma.Sql {
  // The brackets become the stand-ins; the markers and stand-ins the text had itself are removed.
  const clean = Prisma.sql`translate(${text}, ${ANGLE_BRACKETS + HIGHLIGHT_START + HIGHLIGHT_STOP + ANGLE_STAND_INS}, ${ANGLE_STAND_INS})`;
  return Prisma.sql`translate(CASE WHEN char_length(${text}) <= ${HEADLINE_WHOLE_MAX}
    THEN ts_headline('russian', ${clean}, websearch_to_tsquery('russian', ${query}), ${HEADLINE_WHOLE})
    ELSE ts_headline('russian', ${clean}, websearch_to_tsquery('russian', ${query}), ${HEADLINE_FRAGMENTS})
  END, ${ANGLE_STAND_INS}, ${ANGLE_BRACKETS})`;
}

/** How much later than the real limits Prisma's own transaction limits end. */
const BACKSTOP_MS = 1000;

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
  /** Find thread replies too (UL-916); without it only channel messages. */
  replies: boolean;
  /** Leave out the messages about pull requests: the caller may not read their text (UL-330). */
  withoutPullRequests: boolean;
  after: SearchKeyset | null;
  take: number;
  /** Only messages of this author (UL-364). */
  authorId?: string;
  /** Only messages created at or after this moment (UL-364). */
  from?: Date;
  /** Only messages created before this moment (UL-364): the interval is half-open. */
  to?: Date;
}

/**
 * Full-text search over messages (STACK §6). Raw SQL, because Prisma's own `search` filter calls
 * `to_tsvector` without a configuration and never uses the GIN index (prisma/orm#23627).
 */
@Injectable()
export class SearchRepository {
  constructor(
    private readonly prisma: PrismaService,
    /** Only for the queries of `bounded`; lookups stay on the pool of the app. */
    private readonly searchPrisma: SearchPrismaService,
    @Inject(SEARCH_LIMITS_TOKEN) private readonly limits: Pick<SearchLimits, 'poolWaitMs'>,
  ) {}

  /**
   * Runs one search query on the search pool, cut off by Postgres when the budget ends (UL-907).
   * The limit is local to the transaction, so the connection goes back to the pool without it.
   * The time spent waiting for a connection counts too: the budget is read again once it is there.
   * `settings` (more `set_config` columns) go into the same statement, so they take no time of
   * their own between the reading of the budget and the query.
   */
  private async bounded<T>(
    budget: SearchBudget,
    run: (tx: Prisma.TransactionClient) => Promise<T>,
    settings: Prisma.Sql = Prisma.empty,
  ): Promise<T> {
    // Both limits of Prisma are only a backstop, so they end later than the ones that matter.
    const options = {
      maxWait: this.limits.poolWaitMs + BACKSTOP_MS,
      timeout: budget.next() + BACKSTOP_MS,
    };
    try {
      const result = await this.searchPrisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT set_config('statement_timeout', ${String(budget.next())}, true)${settings}`;
        return run(tx);
      }, options);
      budget.check();
      return result;
    } catch (error) {
      if (isQueryTimeout(error)) {
        throw new SearchTimeoutError('The database did not finish the search', { cause: error });
      }
      if (isPoolWaitTimeout(error)) {
        throw new SearchBusyError('No free search connection', { cause: error });
      }
      throw error;
    }
  }

  findWorkspaceBySlug(slug: string) {
    return this.prisma.workspace.findUnique({ where: { slug }, select: { id: true } });
  }

  /**
   * The access part of every search query, written once (STACK §6): the channel must be one of
   * `readableChannelIds` and the message must not be soft-deleted; a support session finds no pull
   * request messages (UL-330). Every branch — full-text, the
   * trigram fallback, the filters of UL-364 — starts its `WHERE` with this, so none can forget it.
   *
   * Thread replies are found only with `replies` (UL-916): a client that did not ask for them
   * expects a `seq` on every hit, which a reply has not (UL-915). A thread outlives its deleted
   * root, so its replies are still found. A support session finds none under a pull request
   * message, deleted or not: that thread discusses what the session may not read.
   */
  private accessible({
    readableChannelIds,
    replies,
    withoutPullRequests,
  }: MessageSearch): Prisma.Sql {
    // A soft delete keeps the root's `kind`.
    const notUnderPullRequest = Prisma.sql`AND (m.parent_id IS NULL OR EXISTS (
      SELECT 1 FROM messages root WHERE root.id = m.parent_id AND root.kind <> 'GITHUB'))`;
    const threads = !replies
      ? Prisma.sql`AND m.parent_id IS NULL`
      : withoutPullRequests
        ? notUnderPullRequest
        : Prisma.empty;
    return Prisma.sql`m.channel_id = ANY(${readableChannelIds}::uuid[]) AND m.deleted_at IS NULL
      ${threads}
      ${withoutPullRequests ? Prisma.sql`AND m.kind <> 'GITHUB'` : Prisma.empty}`;
  }

  /**
   * The user's filters (UL-364) that are not about channels: the author and the date interval.
   * Channel and project filters are applied before the query, by narrowing `readableChannelIds`,
   * so they can never widen access. Every branch adds this right after `accessible`.
   */
  private filters({ authorId, from, to }: MessageSearch): Prisma.Sql {
    const conditions = [
      authorId === undefined ? null : Prisma.sql`m.author_id = ${authorId}::uuid`,
      from === undefined ? null : Prisma.sql`m.created_at >= ${from}`,
      to === undefined ? null : Prisma.sql`m.created_at < ${to}`,
    ].filter((condition) => condition !== null);
    return conditions.length === 0
      ? Prisma.empty
      : Prisma.sql`AND ${Prisma.join(conditions, ' AND ')}`;
  }

  /**
   * The hits of one branch, joined with what a result row shows and cut to one keyset page.
   * `hits` must select `id, seq, parent_id, channel_id, author_id, body, body_text, created_at, edited_at, rank`.
   *
   * `headlineQuery` (the user's text, for the full-text branch) adds the highlighted headline. It
   * is computed in the outer query, over the page only: `ts_headline` parses the text again and is
   * the expensive part, so it must never run for rows the `LIMIT` drops.
   */
  private page(
    client: Pick<Prisma.TransactionClient, '$queryRaw'>,
    hits: Prisma.Sql,
    after: SearchKeyset | null,
    take: number,
    headlineQuery: string | null,
  ) {
    const afterKeyset =
      after === null
        ? Prisma.empty
        : Prisma.sql`AND (hit.rank, hit.id) < (${after.rank}::real, ${after.id}::uuid)`;
    const headline =
      headlineQuery === null
        ? Prisma.sql`NULL::text`
        : headlineOf(Prisma.sql`page.body_text`, headlineQuery);
    return client.$queryRaw<MessageHitRow[]>`
      WITH hit AS (${hits}),
      page AS (
        SELECT hit.id, hit.seq, hit.parent_id, hit.channel_id, c.name AS channel_name, c.type AS channel_type,
               p.key AS project_key, hit.author_id, u.name AS author_name, hit.body,
               hit.body_text,
               hit.created_at, hit.edited_at, hit.rank
        FROM hit
        JOIN channels c ON c.id = hit.channel_id
        LEFT JOIN projects p ON p.id = c.project_id
        JOIN users u ON u.id = hit.author_id
        WHERE TRUE ${afterKeyset}
        ORDER BY hit.rank DESC, hit.id DESC
        LIMIT ${take}
      )
      SELECT page.*, ${headline} AS headline
      FROM page
      ORDER BY page.rank DESC, page.id DESC`;
  }

  findMentionNames(workspaceId: string, bodies: readonly string[]) {
    return findMentionNames(this.prisma, workspaceId, bodies);
  }

  /**
   * The headlines of texts the service built from hits it already has, by id (UL-846): the same
   * highlighting as `page`, over a text with names. It reads no table, so it grants nothing.
   */
  async headlines(
    hits: readonly { id: string; text: string }[],
    query: string,
    budget: SearchBudget,
  ): Promise<Map<string, string>> {
    const rows = await this.bounded(
      budget,
      (tx) => tx.$queryRaw<{ id: string; headline: string }[]>`
        SELECT t.id, ${headlineOf(Prisma.sql`t.text`, query)} AS headline
        FROM unnest(${hits.map((hit) => hit.id)}::uuid[], ${hits.map((hit) => hit.text)}::text[])
          AS t(id, text)`,
    );
    return new Map(rows.map(({ id, headline }) => [id, headline]));
  }

  /**
   * Messages matching `text`, best first (`ts_rank_cd`, ties newest first by the UUIDv7 id), at
   * most `take` of them, after the keyset `after`.
   *
   * The access conditions come first and are not optional (`accessible`); only then the text
   * condition and the ranking.
   *
   * `websearch_to_tsquery('russian', …)` repeats the configuration of the generated
   * `search_tsv` column (migration 20261210120000_message_search_tsv), so the GIN index serves the
   * `@@`. A query of stop words only gives an empty tsquery, which matches nothing: an empty page,
   * not an error.
   */
  async searchMessages(search: MessageSearch, budget: SearchBudget): Promise<MessageHitRow[]> {
    const { readableChannelIds, text, after, take } = search;
    if (readableChannelIds.length === 0) return [];
    return this.bounded(budget, (tx) =>
      this.page(
        tx,
        Prisma.sql`
          SELECT m.id, m.seq, m.parent_id, m.channel_id, m.author_id, m.body, m.body_text, m.created_at, m.edited_at,
                 ts_rank_cd(m.search_tsv, query.tsquery) AS rank
          FROM messages m,
               (SELECT websearch_to_tsquery('russian', ${text}) AS tsquery) query
          WHERE ${this.accessible(search)}
            ${this.filters(search)}
            AND m.search_tsv @@ query.tsquery`,
        after,
        take,
        text,
      ),
    );
  }

  /**
   * The fallback for typos and parts of identifiers (UL-367): messages whose text contains
   * something similar to `text` — `migrtion` finds `migration`, `ConnectionStore` finds
   * `useConnectionStore`. Best first by `word_similarity`, ties newest first.
   *
   * `text <% body_text` is true when some extent of `body_text` has a `word_similarity` with
   * `text` of at least `pg_trgm.word_similarity_threshold`. The default 0.6 misses a letter
   * dropped inside a short word (in the middle of an 8-letter word it scores about 0.55), so the
   * query runs in a transaction with the threshold set to `WORD_SIMILARITY_THRESHOLD` for that
   * transaction only.
   * Trigrams are case-insensitive. The GIN index `messages_body_text_trgm_idx` (`gin_trgm_ops`,
   * migration 20261211090000_message_search_trgm) serves the operator.
   *
   * A query of stop words only (`the`, `and`) gives an empty tsquery: full text found nothing
   * because there is nothing to look for, not because of a typo, and similarity would match
   * every word that starts the same. The `numnode` guard makes that an empty page.
   *
   * Known limit: a fragment from the middle of an identifier needs about six letters or more to
   * reach the threshold (`Vault` in `useSecretVaultClient` does not).
   *
   * Same access conditions as the full-text branch, first (`accessible`).
   */
  async searchMessagesBySimilarity(
    search: MessageSearch,
    budget: SearchBudget,
  ): Promise<MessageHitRow[]> {
    const { readableChannelIds, text, after, take } = search;
    if (readableChannelIds.length === 0) return [];
    return this.bounded(
      budget,
      (tx) =>
        this.page(
          tx,
          Prisma.sql`
          SELECT m.id, m.seq, m.parent_id, m.channel_id, m.author_id, m.body, m.body_text, m.created_at, m.edited_at,
                 word_similarity(${text}::text, m.body_text) AS rank
          FROM messages m
          WHERE ${this.accessible(search)}
            ${this.filters(search)}
            AND numnode(websearch_to_tsquery('russian', ${text})) > 0
            AND ${text}::text <% m.body_text`,
          after,
          take,
          null,
        ),
      // `true`: local to this transaction, so no other query on the pooled connection sees it.
      Prisma.sql`, set_config('pg_trgm.word_similarity_threshold', ${WORD_SIMILARITY_THRESHOLD}, true)`,
    );
  }
}

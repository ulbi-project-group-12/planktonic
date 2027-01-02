import { Inject, Injectable } from '@nestjs/common';
import {
  encodeSearchCursor,
  type SearchMessageHit,
  type SearchMessagesQuery,
  type SearchMessagesResponse,
  SearchMessagesResponseSchema,
  type SearchMode,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { SEARCH_LIMITS_TOKEN, type SearchLimits } from '../../core/prisma/search-limits.js';
import { rateLimitedException } from '../../core/rate-limit/user-rate-limits.js';
import { namedPlainText } from '../messages/mention-names.repository.js';
import { hidesMessageText } from '../messages/support-view.js';
import { headlineFragments } from './headline-fragments.js';
import { SearchBudget, SearchBusyError, SearchTimeoutError } from './search-budget.js';
import {
  HIGHLIGHT_START,
  type MessageHitRow,
  type MessageSearch,
  SearchRepository,
} from './search.repository.js';

function toHit(row: MessageHitRow): SearchMessageHit {
  return {
    id: row.id,
    seq: row.seq?.toString() ?? null,
    threadRootId: row.parent_id,
    channel: {
      id: row.channel_id,
      name: row.channel_name,
      type: row.channel_type,
      projectKey: row.project_key,
    },
    author: { id: row.author_id, name: row.author_name },
    createdAt: row.created_at.toISOString(),
    editedAt: row.edited_at?.toISOString() ?? null,
    text: row.body_text,
    fragments:
      row.headline === null
        ? [{ text: row.body_text, match: false }]
        : headlineFragments(row.headline),
  };
}

/**
 * The headline over the named text, unless it lost every match the stored text had: a name can
 * break a phrase, and in a long message the passage would then be the start of the text.
 */
function keptHighlight(stored: string | null, named: string | undefined): string | null {
  if (named === undefined) return stored;
  const lost = !named.includes(HIGHLIGHT_START) && stored?.includes(HIGHLIGHT_START) === true;
  return lost ? stored : named;
}

/**
 * Fewest letters and digits a query needs for the trigram fallback (UL-367). A query without any
 * has no trigrams at all, and the GIN index would then scan every entry; a query of one or two
 * letters has a few padded trigrams but matches far too much to be a useful "similar" result.
 */
const TRIGRAM_MIN_LENGTH = 3;

function hasTrigrams(text: string): boolean {
  return (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= TRIGRAM_MIN_LENGTH;
}

/** What a search is told when others hold every search connection: they end within the budget. */
const BUSY_RETRY_AFTER_MS = 2000;

/** Search rules (STACK §6): who may search where, and the paging around the query. */
@Injectable()
export class SearchService {
  constructor(
    private readonly repository: SearchRepository,
    private readonly access: AccessService,
    private readonly metrics: MetricsService,
    @Inject(SEARCH_LIMITS_TOKEN) private readonly limits: SearchLimits,
  ) {}

  /**
   * One page of the caller's message search in the workspace. Only the channels the caller may
   * read right now take part (ADR-0002 §4), so a message of a channel they cannot see is never
   * found, and nothing in the answer tells that it exists. A workspace the caller is not an active
   * member of is "not found" (ADR-0002 §0).
   */
  async searchMessages(
    slug: string,
    userId: string,
    query: SearchMessagesQuery,
  ): Promise<SearchMessagesResponse> {
    const user = { id: userId };
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    if (!workspace || (await this.access.getWorkspaceRole(user, workspace.id)) === null) {
      throw apiError(404, 'workspace.not_found');
    }
    // The project filter narrows the readable set itself; requested channels are intersected
    // with it, never trusted (STACK §6): an id the caller cannot read just drops out.
    let readableChannelIds = await this.access.listReadableChannelIds(
      user,
      workspace.id,
      query.projectId,
    );
    if (query.channelIds !== undefined) {
      const requested = new Set(query.channelIds.map((id) => id.toLowerCase()));
      readableChannelIds = readableChannelIds.filter((id) => requested.has(id.toLowerCase()));
    }
    const cursor = query.cursor ?? null;
    // One row more than the page tells whether a next page exists without a count query.
    const search: MessageSearch = {
      readableChannelIds,
      text: query.q,
      replies: query.replies ?? false,
      withoutPullRequests: hidesMessageText('GITHUB'),
      after: cursor === null ? null : { rank: cursor.rank, id: cursor.id },
      take: query.limit + 1,
      ...(query.authorId === undefined ? {} : { authorId: query.authorId }),
      ...(query.from === undefined ? {} : { from: new Date(query.from) }),
      ...(query.to === undefined ? {} : { to: new Date(query.to) }),
    };

    try {
      return await this.findPage(workspace.id, query, search);
    } catch (error) {
      // Not a 5xx: the web repeats those by itself, and the same slow query would run three times.
      if (error instanceof SearchTimeoutError) {
        this.metrics.searchTimeouts.inc();
        throw apiError(422, 'search.timeout');
      }
      if (error instanceof SearchBusyError) throw rateLimitedException(BUSY_RETRY_AFTER_MS);
      throw error;
    }
  }

  /**
   * The search itself. Its queries on the search pool share one time budget (UL-907); the lookup of
   * mention names is on the pool of the app and has no limit of its own.
   */
  private async findPage(
    workspaceId: string,
    query: SearchMessagesQuery,
    search: MessageSearch,
  ): Promise<SearchMessagesResponse> {
    const budget = new SearchBudget(this.limits);
    const cursor = query.cursor ?? null;
    // Every page of one search keeps the mode of its first page, carried in the cursor.
    let mode: SearchMode = cursor?.mode ?? 'fts';
    // A `t:` cursor can be forged, so the trigram guard holds on later pages too: such a query
    // gets an empty page instead of a whole-index scan.
    let rows =
      mode === 'fts'
        ? await this.repository.searchMessages(search, budget)
        : hasTrigrams(query.q)
          ? await this.repository.searchMessagesBySimilarity(search, budget)
          : [];
    // The trigram fallback (UL-367) runs only when full-text search finds nothing at all, and
    // only for a query long enough to have trigrams.
    if (mode === 'fts' && cursor === null && rows.length === 0 && hasTrigrams(query.q)) {
      mode = 'trigram';
      rows = await this.repository.searchMessagesBySimilarity(search, budget);
    }

    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    const named = await this.withMentionNames(workspaceId, page, query.q, budget);
    return SearchMessagesResponseSchema.parse({
      items: named.map(toHit),
      nextCursor:
        rows.length > query.limit && last !== undefined
          ? encodeSearchCursor(mode, last.rank, last.id)
          : null,
      approximate: mode === 'trigram',
    });
  }

  /**
   * The rows as the reader sees them: a mention shows the person's current name (UL-846). Only the
   * hits whose text changes are highlighted again, all in one query; the order stays.
   */
  private async withMentionNames(
    workspaceId: string,
    rows: MessageHitRow[],
    q: string,
    budget: SearchBudget,
  ): Promise<MessageHitRow[]> {
    const names = await this.repository.findMentionNames(
      workspaceId,
      rows.map((row) => row.body),
    );
    if (names.size === 0) return rows;
    const named = rows.map((row) => ({
      row,
      text: namedPlainText(row.body, row.body_text, names),
    }));
    const highlighted = named.filter(
      ({ row, text }) => row.headline !== null && text !== row.body_text,
    );
    const headlines =
      highlighted.length === 0
        ? new Map<string, string>()
        : await this.repository.headlines(
            highlighted.map(({ row, text }) => ({ id: row.id, text })),
            q,
            budget,
          );
    return named.map(({ row, text }) => ({
      ...row,
      body_text: text,
      headline: keptHighlight(row.headline, headlines.get(row.id)),
    }));
  }
}

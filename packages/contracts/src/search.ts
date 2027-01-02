import { z } from 'zod';
import { ChannelType } from './channel.js';
import { MessageSeq } from './message.js';
import { WorkspaceSlugParamsSchema } from './workspace.js';

/** Longest search query, in characters after trimming. */
export const SEARCH_QUERY_MAX_LENGTH = 200;

/** Most hits one search page returns. */
export const SEARCH_PAGE_LIMIT = 50;

/** Most channels one search may be narrowed to. */
export const SEARCH_CHANNEL_FILTER_MAX = 50;

/** Page size when the client sends no `limit`. */
export const SEARCH_PAGE_DEFAULT_LIMIT = 20;

const NUL = '\u0000';

/**
 * Path params of `GET /workspaces/:slug/search/messages`. Search runs inside one workspace: the
 * set of channels it may look in is the caller's readable channels of that workspace (ADR-0002
 * §4), so the slug is part of the route like every other workspace resource.
 */
export const SearchMessagesParamsSchema = WorkspaceSlugParamsSchema;

export type SearchMessagesParams = z.infer<typeof SearchMessagesParamsSchema>;

/**
 * How a page was found: `fts` — full-text search with word forms; `trigram` — the fallback for
 * typos and parts of identifiers (UL-367), used when full-text search finds nothing.
 */
export const SearchMode = z.enum(['fts', 'trigram']);

export type SearchMode = z.infer<typeof SearchMode>;

/**
 * The page cursor on the wire: `<rank>~<message id>` of the last hit of the previous page, with a
 * `t:` prefix when the pages come from the trigram fallback. Clients treat it as opaque and only
 * send back the `nextCursor` they got; the server parses it into the keyset it continues after.
 */
const SEARCH_CURSOR_PATTERN =
  /^(t:)?((?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:e-?[0-9]+)?)~([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export const SearchCursor = z
  .string()
  .max(80)
  .regex(SEARCH_CURSOR_PATTERN, 'cursor must be a nextCursor returned by a previous page')
  .transform((value) => {
    const [, trigram, rank = '', id = ''] = SEARCH_CURSOR_PATTERN.exec(value) ?? [];
    const mode: SearchMode = trigram === undefined ? 'fts' : 'trigram';
    return { mode, rank: Number(rank), id };
  })
  // The rank is compared as a Postgres `real`: a value a float4 cannot hold (overflow, or a
  // non-zero value that underflows to 0) would make the query fail, so it is no cursor.
  .refine(
    ({ rank }) => Number.isFinite(Math.fround(rank)) && (rank === 0 || Math.fround(rank) !== 0),
    'cursor is out of range',
  );

/** Builds the `nextCursor` of a page from its last hit. The inverse of `SearchCursor`. */
export function encodeSearchCursor(mode: SearchMode, rank: number, id: string): string {
  return `${mode === 'trigram' ? 't:' : ''}${String(rank)}~${id.toLowerCase()}`;
}

/**
 * Query of `GET /workspaces/:slug/search/messages`.
 *
 * - `q`: what to look for, 1..`SEARCH_QUERY_MAX_LENGTH` characters after trimming. Any text is
 *   accepted: the server hands it to Postgres `websearch_to_tsquery`, which understands quotes
 *   (`"exact phrase"`), `or` and `-word` and never fails on syntax. A query of stop words only
 *   ("the", "and") is valid and finds nothing.
 * - `cursor`: the `nextCursor` of the previous page; absent for the first page.
 * - `limit`: page size, `1..SEARCH_PAGE_LIMIT`, default `SEARCH_PAGE_DEFAULT_LIMIT`.
 *
 * - `replies`: `true` to find replies in threads too (UL-916). Without it only channel messages
 *   are found, each with a `seq`: installed apps that require a `seq` keep working.
 *
 * Filters (UL-364), all optional, all narrowing the channels the caller may read — never widening
 * them:
 * - `projectId`: only channels of this project;
 * - `channelIds`: only these channels (`?channelIds=a&channelIds=b`, up to
 *   `SEARCH_CHANNEL_FILTER_MAX`). An id the caller cannot read simply drops out: no hit, no
 *   error, nothing that tells the channel exists;
 * - `authorId`: only messages of this author;
 * - `from` / `to`: the half-open interval `from <= createdAt < to`, ISO 8601 with an offset. The
 *   client turns "from March 1 to March 5" into the start of March 1 and the start of March 6 in
 *   the user's time zone.
 *
 * Unknown keys are dropped, not rejected, as in the other queries.
 */
export const SearchMessagesQuerySchema = z
  .object({
    q: z
      .string()
      .trim()
      .min(1)
      .max(SEARCH_QUERY_MAX_LENGTH)
      .refine((q) => !q.includes(NUL), {
        message: 'Must not contain a null character',
        params: { code: 'validation.null_character' },
      }),
    cursor: SearchCursor.optional(),
    limit: z
      .string()
      .regex(/^[1-9][0-9]*$/, 'limit must be a positive integer')
      .max(3)
      .transform(Number)
      .pipe(z.number().max(SEARCH_PAGE_LIMIT))
      .default(SEARCH_PAGE_DEFAULT_LIMIT),
    replies: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    projectId: z.uuid().optional(),
    channelIds: z
      .union([z.uuid(), z.array(z.uuid()).min(1).max(SEARCH_CHANNEL_FILTER_MAX)])
      .transform((value) => (Array.isArray(value) ? value : [value]))
      .optional(),
    authorId: z.uuid().optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
  })
  .refine(
    ({ from, to }) => from === undefined || to === undefined || Date.parse(from) < Date.parse(to),
    { message: 'from must be earlier than to', path: ['to'] },
  );

/** The query as the client writes it (strings), before parsing. */
export type SearchMessagesQueryInput = z.input<typeof SearchMessagesQuerySchema>;
/** The parsed query: `cursor` is a keyset, `limit` a number with its default applied. */
export type SearchMessagesQuery = z.output<typeof SearchMessagesQuerySchema>;

/** The channel a hit was found in: enough to label the row and link to the channel. */
export const SearchHitChannelSchema = z.object({
  id: z.uuid(),
  /** Channel name; `null` for a direct message or a group conversation, which have none. */
  name: z.string().nullable(),
  type: ChannelType,
  /** Key of the channel's project; `null` for direct messages and group conversations. */
  projectKey: z.string().nullable(),
});

export type SearchHitChannel = z.infer<typeof SearchHitChannelSchema>;

/**
 * A piece of a hit's text (UL-365): `match` marks a word the query matched, to show highlighted.
 * Fragments are plain text: the screen renders each as a text node (a matched one in `<mark>`),
 * never as HTML, so a message that contains markup shows it as text.
 */
export const SearchTextFragmentSchema = z.object({
  text: z.string(),
  match: z.boolean(),
});

export type SearchTextFragment = z.infer<typeof SearchTextFragmentSchema>;

/**
 * One found message. Only messages of channels the caller may read right now are ever returned,
 * and never a deleted one (ADR-0002 §0, STACK §6). A thread reply is returned only with
 * `replies=true`, also when the root of its thread is deleted: the thread stays open.
 */
export const SearchMessageHitSchema = z.object({
  id: z.uuid(),
  /**
   * Position in the channel, for opening the channel at this message; `null` for a thread reply,
   * which has no number in the channel.
   */
  seq: MessageSeq.nullable(),
  /** The root of the thread the message replies in; `null` for a channel message. */
  threadRootId: z.uuid().nullable(),
  channel: SearchHitChannelSchema,
  author: z.object({ id: z.uuid(), name: z.string() }),
  /** ISO 8601 timestamp. */
  createdAt: z.iso.datetime(),
  /** ISO 8601 timestamp of the last edit, or `null` for a message never edited. */
  editedAt: z.iso.datetime().nullable(),
  /**
   * The message as plain text, without Markdown markup and link addresses, a mention as `@` with
   * the person's current name (a bare `@` for someone who is not in the workspace). The search
   * matched the text without names. Render it as text, never as HTML.
   */
  text: z.string(),
  /**
   * The text to show in the result, split around the matched words (UL-365). A short message is
   * whole; a long one is cut to the passages around the matches, joined with " … ". A
   * similarity-fallback hit (`approximate`) has one fragment, the whole text, with no match.
   * When a mentioned person's name breaks a phrase match, the fragments stay those of the text
   * without names, so they show a bare `@` while `text` has the name (UL-846).
   */
  fragments: z.array(SearchTextFragmentSchema),
});

export type SearchMessageHit = z.infer<typeof SearchMessageHitSchema>;

/**
 * One page of hits, best match first (ties: newest first). `nextCursor` is the `cursor` of the
 * next page, or `null` when this page is the last.
 *
 * `approximate` is `true` when full-text search found nothing and the hits come from the
 * similarity fallback (a typo, a part of an identifier, UL-367): the screen can say "showing
 * similar results". Every page of one search keeps the mode of its first page.
 */
export const SearchMessagesResponseSchema = z.object({
  items: z.array(SearchMessageHitSchema),
  nextCursor: z.string().nullable(),
  approximate: z.boolean(),
});

export type SearchMessagesResponse = z.infer<typeof SearchMessagesResponseSchema>;

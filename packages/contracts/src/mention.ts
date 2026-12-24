import { z } from 'zod';
import { ChannelType } from './channel.js';
import { MessageSeq } from './message.js';

/**
 * How a message body names a person (UL-234, UL-253): the token `<@userId>`, with the user's id,
 * never their name. The composer (UL-253) writes it and the feed renders it as `@Name` with the
 * name the user has now, so renaming someone does not break old mentions, and two people with the
 * same name stay apart. The server alone decides who was mentioned: it reads these tokens from the
 * stored body when the message is sent (`mentionedUserIds`), whatever the client thinks.
 *
 * The id is a UUID in any letter case; the server lower-cases it, the form Postgres prints.
 * Anything else between `<@` and `>` is plain text, not a mention.
 */
export const MENTION_PATTERN =
  /<@([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})>/g;

/** The token that mentions `userId` in a message body: `<@userId>`. */
export function mentionToken(userId: string): `<@${string}>` {
  return `<@${userId.toLowerCase()}>`;
}

/**
 * The distinct ids mentioned in `body`, lower-cased, in order of first appearance. Whether each
 * one may be notified (reads the channel, is not the author) is the server's decision, not this
 * function's.
 */
export function mentionedUserIds(body: string): string[] {
  const ids = new Set<string>();
  for (const [, id = ''] of body.matchAll(MENTION_PATTERN)) {
    ids.add(id.toLowerCase());
  }
  return [...ids];
}

/**
 * `@here` in a message body (UL-235, UL-253): the token `<!here>`, exactly so. The composer writes
 * it when `@here` is picked and the feed renders it as `@here`; a hand-typed `@here` is plain text.
 *
 * The rule (UL-235): it mentions everyone who may read the channel when the message is sent or
 * edited, except the author, whether or not they are online. Presence (UL-237) is a hint that
 * changes every few seconds, while a mention row stays counted until it is read, so someone who was
 * away still finds it when they come back. A person also named with `<@userId>` in the same message
 * gets one mention, of kind `USER`.
 */
export const HERE_MENTION = '<!here>';

/** Whether `body` mentions `@here` (`<!here>`). */
export function mentionsHere(body: string): boolean {
  return body.includes(HERE_MENTION);
}

/**
 * What a mention row says (`mentions.kind`). `USER`: the person was named with `<@userId>`.
 * `HERE`: the message says `<!here>` and the person reads the channel (UL-235).
 */
export const MENTION_KINDS = ['USER', 'HERE'] as const;

export const MentionKind = z.enum(MENTION_KINDS);

export type MentionKind = z.infer<typeof MentionKind>;

/** How many of the caller's mentions one page of "My work" holds by default, and at most (UL-311). */
export const MY_MENTIONS_PAGE_DEFAULT_LIMIT = 30;
export const MY_MENTIONS_PAGE_LIMIT = 50;

/** The most characters (code points) of a message's plain text a mention in the list carries. */
export const MY_MENTION_EXCERPT_LENGTH = 140;

/**
 * The list cursor: `{createdAt}_{mentionId}` of the last item of the previous page. Opaque to the
 * client, which passes back `nextCursor` as it got it.
 */
const MyMentionsCursor = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    'cursor must be the nextCursor of a previous page',
  )
  // The shape alone lets through a date that does not exist (month 13) or that Postgres does not
  // know (year 0): that would fail in the query as a 500, so it is a 400 here.
  .refine((cursor) => Date.parse(cursor.slice(0, cursor.lastIndexOf('_'))) > 0, {
    message: 'cursor must be the nextCursor of a previous page',
  });

/** `GET /workspaces/:slug/my-mentions?cursor=&limit=`. Newest mentions first. */
export const ListMyMentionsQuerySchema = z.object({
  cursor: MyMentionsCursor.optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]*$/, 'limit must be a positive integer')
    .max(3)
    .transform(Number)
    .pipe(z.number().max(MY_MENTIONS_PAGE_LIMIT))
    .default(MY_MENTIONS_PAGE_DEFAULT_LIMIT),
});

export type ListMyMentionsQuery = z.output<typeof ListMyMentionsQuerySchema>;

/** Splits a cursor into its parts; the schema has already checked its form. */
export function parseMyMentionsCursor(cursor: string): { createdAt: Date; id: string } {
  const separator = cursor.lastIndexOf('_');
  return {
    createdAt: new Date(cursor.slice(0, separator)),
    id: cursor.slice(separator + 1).toLowerCase(),
  };
}

export function myMentionsCursor(createdAt: string, id: string): string {
  return `${createdAt}_${id}`;
}

/**
 * One mention of the caller, for "My work" (UL-311). Only mentions in channels the caller may read
 * now, in messages that are not deleted.
 */
export const MyMentionSchema = z.object({
  /** The mention's own id, not the message's. */
  id: z.uuid(),
  kind: MentionKind,
  /** ISO 8601: when the person was mentioned (an edit can add a mention to an older message). */
  createdAt: z.iso.datetime(),
  message: z.object({
    id: z.uuid(),
    channelId: z.uuid(),
    /** `null` for a thread reply, which has no number in the channel. */
    seq: MessageSeq.nullable(),
    /** The root of the thread the message replies in; `null` for a channel message. */
    threadRootId: z.uuid().nullable(),
    /**
     * The start of the message as plain text, without Markdown and link addresses: at most
     * `MY_MENTION_EXCERPT_LENGTH` characters, cut without a mark. A mention reads as `@` with the
     * person's current name; someone who is not in the workspace stays a bare `@`.
     */
    excerpt: z.string(),
    author: z.object({ id: z.uuid(), name: z.string() }),
  }),
  channel: z.object({
    id: z.uuid(),
    /** The channel name; `null` for a DM or a group, which the client titles itself. */
    name: z.string().nullable(),
    type: ChannelType,
  }),
});

export type MyMention = z.infer<typeof MyMentionSchema>;

export const ListMyMentionsResponseSchema = z.object({
  items: z.array(MyMentionSchema),
  /** Pass back as `cursor` for the next (older) page; `null` on the last page. */
  nextCursor: z.string().nullable(),
});

export type ListMyMentionsResponse = z.infer<typeof ListMyMentionsResponseSchema>;

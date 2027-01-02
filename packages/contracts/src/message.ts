import { z } from 'zod';
import { FileStatus } from './file.js';
import { PullRequestSummarySchema } from './pull-request.js';
import { MessageReactionSchema } from './reaction.js';
import { TaskStatusSchema } from './task.js';

/** Upper bound for a message body, in characters. */
export const MESSAGE_BODY_MAX_LENGTH = 4000;

/** Upper bound of files sent with one message. */
export const MESSAGE_ATTACHMENTS_MAX = 10;

/**
 * A file sent with a message (UL-263): enough for the feed to draw the attachment block, and,
 * for an image, its pixel size so the feed reserves the space before the preview loads (UL-267;
 * null until the preview worker has read it, UL-266).
 */
export const MessageAttachment = z.object({
  fileId: z.uuid(),
  name: z.string(),
  mime: z.string(),
  size: z.number().int().nonnegative(),
  status: FileStatus,
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
});

export type MessageAttachment = z.infer<typeof MessageAttachment>;

/**
 * Idempotency key of a message: a UUIDv7 the client makes once per message (not per retry) and
 * sends again on every retry (UL-126, STACK §4.3). Unique per author, not globally.
 * Lowercased on parse: Postgres returns `uuid` in lowercase, so the key the client sent and the
 * key in the response compare equal as strings.
 */
export const ClientMsgId = z.uuidv7().toLowerCase();

export type ClientMsgId = z.infer<typeof ClientMsgId>;

/**
 * Path params of the channel's messages routes (`/channels/:channelId/messages`). Validated by the
 * same pipe as bodies, so a malformed id is a `ValidationErrorResponse` with `path: 'channelId'`.
 * The letter case is kept as sent: Postgres compares `uuid` case-insensitively.
 */
export const ChannelMessagesParams = z.object({ channelId: z.uuid() });

export type ChannelMessagesParams = z.infer<typeof ChannelMessagesParams>;

/**
 * Body of `POST` a message. The channel comes from the path, the author from the session.
 *
 * Idempotent on `(author, clientMsgId)`: a retry with a key the author already used returns the
 * stored message (same `id`, same `seq`, `201` again) and creates nothing. The stored message is the
 * canonical answer, so a retry with a different `body` still gets the original back.
 */
export const CreateMessageBody = z
  .object({
    clientMsgId: ClientMsgId,
    /** May be empty when the message carries files (UL-263). */
    body: z.string().max(MESSAGE_BODY_MAX_LENGTH).default(''),
    /**
     * Files to send with the message (UL-263): each uploaded by the author into this channel,
     * READY, and not attached anywhere yet; otherwise 400 `message.attachment_invalid`. Ignored
     * on a retry: the stored message keeps the files it was sent with.
     */
    attachmentIds: z.array(z.uuid()).max(MESSAGE_ATTACHMENTS_MAX).default([]),
  })
  .refine((value) => value.body !== '' || value.attachmentIds.length > 0, {
    path: ['body'],
    params: { code: 'validation.required' },
    message: 'A message needs text or a file',
  });

export type CreateMessageBody = z.infer<typeof CreateMessageBody>;

/**
 * `POST /channels/:channelId/messages/:messageId/forward` (UL-200): forwards one message of the
 * path's channel into `targetChannelId` as a new message, with an optional note as its body.
 * Idempotent on `clientMsgId` like an ordinary send. The sender must read the source and be
 * allowed to post in the target; a message from a non-public channel (private, DM, group) cannot
 * go to a public channel (`403 message.forward_forbidden`). Only text is forwarded.
 */
export const ForwardMessageBody = z.object({
  targetChannelId: z.uuid(),
  clientMsgId: ClientMsgId,
  // Whitespace alone is no note: the copy then shows only the forwarded card.
  note: z.string().trim().max(MESSAGE_BODY_MAX_LENGTH).default(''),
});

export type ForwardMessageBodyInput = z.input<typeof ForwardMessageBody>;
export type ForwardMessageBody = z.output<typeof ForwardMessageBody>;

/**
 * A channel sequence number on the wire: a decimal string, because it is `BigInt` in the database
 * and a JS number loses precision past 2^53 (UL-212).
 */
export const MessageSeq = z.string().regex(/^[1-9][0-9]*$/);

export type MessageSeq = z.infer<typeof MessageSeq>;

/**
 * The plaque a message carries for a task created from it (UL-284): the key links to the task
 * card, the title and status say at a glance what became of the discussion. No ids the client
 * never uses: the card route is keyed by the composite key alone.
 */
export const MessageTaskSchema = z.object({
  /** Composite task key like `WEB-12` — the label of the plaque. */
  key: z.string(),
  /** Key of the task's project: the card route needs it next to the composite key. */
  projectKey: z.string(),
  title: z.string(),
  /** Display status of the task: the category of its board column, as in the task responses. */
  status: TaskStatusSchema,
});

export type MessageTask = z.infer<typeof MessageTaskSchema>;

/**
 * What a forwarded copy carries of its original (UL-200): an immutable snapshot taken at forwarding
 * time, never updated by later edits or the deletion of the original, and a link to it. The
 * original's author is deliberately not included. The link names the original's channel; opening
 * it is an ordinary channel page, which answers "not found" to anyone who cannot read that
 * channel, so the link opens only for readers of the source.
 */
export const ForwardedMessage = z.object({
  messageId: z.uuid(),
  channelId: z.uuid(),
  body: z.string(),
  /** ISO 8601: when the original was posted. */
  createdAt: z.iso.datetime(),
});

export type ForwardedMessage = z.infer<typeof ForwardedMessage>;

/** How many of the newest distinct repliers a thread root lists (UL-242, for the avatars in UL-244). */
export const THREAD_RECENT_REPLIERS_LIMIT = 3;

/**
 * The thread under a channel message (UL-242): present only on a root that has replies. Tombstoned
 * replies still count: `replyCount` is how many replies were ever posted, so it never goes down.
 */
export const ThreadSummarySchema = z.object({
  replyCount: z.number().int().min(1),
  /** ISO 8601 timestamp of the newest reply. */
  lastReplyAt: z.iso.datetime(),
  /**
   * Authors of the newest replies, newest first, each once, at most
   * `THREAD_RECENT_REPLIERS_LIMIT`. Deleted replies do not make their authors "recent".
   */
  recentReplierIds: z.array(z.uuid()).max(THREAD_RECENT_REPLIERS_LIMIT),
});

export type ThreadSummary = z.infer<typeof ThreadSummarySchema>;

/**
 * Fields every message carries, channel message and thread reply alike. A reply (UL-242) has no
 * channel `seq`: see `ThreadReplyResponse` in `thread.ts`.
 */
const messageFields = {
  id: z.uuid(),
  channelId: z.uuid(),
  authorId: z.uuid(),
  /** The key the author sent with `POST`; lets the client match its pending message (UL-126). */
  clientMsgId: z.uuid(),
  body: z.string(),
  /** ISO 8601 timestamp. */
  createdAt: z.iso.datetime(),
  /** Version for optimistic locking on edit; starts at 1 and increments by 1 on every successful PATCH and on the soft delete. */
  version: z.number().int().min(1),
  /** ISO 8601 timestamp of the last successful edit, or `null` for a message that has never been edited or is deleted. */
  editedAt: z.iso.datetime().nullable(),
  /** ISO 8601 timestamp of soft deletion, or `null` while the message is active. */
  deletedAt: z.iso.datetime().nullable(),
  /**
   * `true` when a channel manager or workspace admin deleted someone else's message (UL-478, ADR-0002 §7): the client then
   * shows "deleted by admin" instead of "deleted". Always `false` for an active message and for a
   * message its author deleted. Who the moderator was is not exposed.
   */
  deletedByModerator: z.boolean(),
  /**
   * Tasks created from this message (UL-284), each as its key, title and board status. Only
   * the history `GET` fills the array: `POST`/`PATCH` answers leave it out, a fresh message
   * has no tasks yet anyway. A task whose project the reader cannot read is absent entirely —
   * its key and title are as hidden as the project itself.
   */
  tasks: z.array(MessageTaskSchema).optional(),
};

/** Shared fields of a message as a schema, for `ThreadReplyResponse` to extend. */
export const MessageFieldsSchema = z.object(messageFields);

/**
 * A channel message as the API returns it (also the `POST` and `PATCH` response). Thread replies
 * never appear here: the feed, `PATCH` and `DELETE` of the channel routes see roots only (UL-242).
 */
export const MessageResponse = z.object({
  ...messageFields,
  /** Per-channel sequence number, gapless from "1" (`messages.seq` in the database). */
  seq: MessageSeq,
  /**
   * The thread under this message (UL-242), when it has replies; absent otherwise. Only the
   * history `GET` and the thread `GET` fill it.
   */
  thread: ThreadSummarySchema.optional(),
  /**
   * Files sent with the message (UL-263), in history, `POST` answers and `message:new`. Absent
   * means none; a deleted message lists none.
   */
  attachments: z.array(MessageAttachment).optional(),

  /**
   * For a forwarded copy, the original's snapshot (UL-200): then `body` is the forwarder's note and
   * may be empty. Absent for an ordinary message and for a deleted copy (its tombstone keeps no
   * text).
   */
  forwarded: ForwardedMessage.optional(),
  /**
   * Reaction chips under the message (UL-246), in display order, each with its count and whether
   * the reader put it. Only the history `GET` fills the array, and only when there is at least one
   * reaction; a tombstone shows none. The reaction routes answer with the new summary themselves.
   * Thread replies (UL-242) carry no reactions: the reaction routes answer `404` for a reply.
   */
  reactions: z.array(MessageReactionSchema).optional(),
  /**
   * On the one message the server posts about a pull request (UL-330): that pull request as it is
   * now. Its `body` says the same in Markdown for a client that does not know the field, and its
   * `authorId` is a stand-in: nobody wrote it, and nobody can edit it. Sent with the history `GET`,
   * the thread `GET` and `message:new`. Absent for every other message, a deleted one, one in a
   * channel the pull requests no longer go to, and for whoever may not see the repository.
   */
  pullRequest: PullRequestSummarySchema.optional(),
  /**
   * `true` on the message the server posted about a pull request, also where `pullRequest` is absent
   * (UL-1137): deleted, in a former notification channel, after a disconnect, or for a reader who
   * may not see the repository. A client counts it as nobody's own (UL-1044). It says nothing of the
   * repository or the pull request. Absent means `false`, except from a server older than the field:
   * `pullRequest` still tells then. Never on a thread reply or a forwarded copy.
   */
  isPullRequest: z.boolean().optional(),
});

export type MessageResponse = z.infer<typeof MessageResponse>;

/**
 * Path params of a single message route (`/channels/:channelId/messages/:messageId`).
 * Both ids are UUIDs; letter case is kept as sent.
 */
export const ChannelMessageParams = z.object({
  channelId: z.uuid(),
  messageId: z.uuid(),
});

export type ChannelMessageParams = z.infer<typeof ChannelMessageParams>;

/**
 * Body of `PATCH` to edit an own message.
 *
 * `version` is the value the client read when it opened the editor; the update is atomic on
 * `(id, channelId, authorId, version)`, so an edit made elsewhere in the meantime is rejected.
 */
export const UpdateMessageBody = z.object({
  body: z.string().min(1).max(MESSAGE_BODY_MAX_LENGTH),
  version: z.number().int().min(1).max(2147483647),
});

export type UpdateMessageBody = z.infer<typeof UpdateMessageBody>;

/** Most messages one `GET` returns, and its default page size (STACK §4.4). */
export const MESSAGES_PAGE_LIMIT = 100;

/** Largest value of a Postgres `bigint`, the type of `messages.seq`. */
const SEQ_MAX = 2n ** 63n - 1n;

/** A decimal `seq` cursor, bounded by the Postgres `bigint` range; `zero`: `"0"` ("after nothing") too. */
export const seqCursor = (name: string, zero: boolean) =>
  z
    .string()
    .regex(
      zero ? /^(0|[1-9][0-9]*)$/ : /^[1-9][0-9]*$/,
      `${name} must be a ${zero ? 'non-negative' : 'positive'} integer`,
    )
    .max(19)
    // zod runs every check even after the regex fails, so the refine tests the digits again before
    // `BigInt` (which throws on anything else).
    .refine(
      (value) => !/^[0-9]+$/.test(value) || BigInt(value) <= SEQ_MAX,
      `${name} is out of range`,
    );

const seqQueryParam = (name: string, zero: boolean) => seqCursor(name, zero).optional();

/**
 * Query of `GET` messages. Every field arrives as a string (a query string has no numbers), so the
 * schema checks the digits itself instead of coercing: `Number('1e2')` or `Number(' 7 ')` would pass a
 * coercion and mean something the client never sent.
 *
 * - `afterSeq`: only messages with a greater `seq`, oldest first (the reconnect catch-up, UL-130).
 *   `"0"` is allowed ("after nothing").
 * - `beforeSeq`: only messages with a smaller `seq`, newest first in the database and then reversed
 *   into the response's oldest-first order (history scrolling, UL-183).
 * - `aroundSeq`: a window around one message (the first unread, UL-233): up to `floor(limit / 2)`
 *   messages with a smaller `seq`, then the rest of `limit` from `aroundSeq` itself onwards. The
 *   message need not exist (a deleted row is a tombstone, a seq past the end gives the tail).
 * - `aroundMessageId`: the window of `aroundSeq`, for a client that knows only the message's id (a
 *   link to a message, UL-861). A deleted message is found (its tombstone keeps the `seq`); an id
 *   that is not a message of this channel's feed is 404 `message.not_found`, whatever the reason:
 *   unknown, in another channel, or a thread reply.
 * - The four cursors are mutually exclusive. All absent: the newest page.
 * - `limit`: page size, `1..MESSAGES_PAGE_LIMIT`, default `MESSAGES_PAGE_LIMIT`.
 *
 * Unknown keys are dropped, not rejected: caches and proxies add their own.
 */
export const GetMessagesQuery = z
  .object({
    afterSeq: seqQueryParam('afterSeq', true),
    beforeSeq: seqQueryParam('beforeSeq', false),
    aroundSeq: seqQueryParam('aroundSeq', false),
    aroundMessageId: z.uuid().optional(),
    limit: z
      .string()
      .regex(/^[1-9][0-9]*$/, 'limit must be a positive integer')
      .max(3)
      .transform(Number)
      .pipe(z.number().max(MESSAGES_PAGE_LIMIT))
      .default(MESSAGES_PAGE_LIMIT),
  })
  .refine(
    (query) =>
      [query.afterSeq, query.beforeSeq, query.aroundSeq, query.aroundMessageId].filter(
        (cursor) => cursor !== undefined,
      ).length <= 1,
    { message: 'afterSeq, beforeSeq, aroundSeq and aroundMessageId cannot be used together' },
  );

/** How a `GET` with `aroundSeq` or `aroundMessageId` splits `limit`: this many older messages, the rest from the seq on. */
export const aroundSplit = (limit: number): { before: number; after: number } => {
  const before = Math.floor(limit / 2);
  return { before, after: limit - before };
};

/** The query as the client writes it (strings), before parsing. */
export type GetMessagesQueryInput = z.input<typeof GetMessagesQuery>;
/** The parsed query: `limit` is a number with its default applied. */
export type GetMessagesQuery = z.output<typeof GetMessagesQuery>;

/**
 * `GET` response: one page of the channel's messages, always oldest first.
 *
 * `hasMore` says the page is not the whole range it was asked for:
 * - with `afterSeq`: more messages newer than the page exist (the client fell too far behind, so
 *   it drops its feed and loads the newest page instead of paging forward, UL-130);
 * - with `beforeSeq`: older messages exist before the page;
 * - with `aroundSeq` or `aroundMessageId`: older messages exist before the window (and `hasMoreAfter` says whether newer
 *   ones exist after it);
 * - without a cursor (the newest page): older messages exist.
 *
 * `hasMoreAfter` is sent only with `aroundSeq` (UL-233) and `aroundMessageId` (UL-861).
 */
export const GetMessagesResponse = z.object({
  messages: z.array(MessageResponse),
  hasMore: z.boolean(),
  hasMoreAfter: z.boolean().optional(),
});

export type GetMessagesResponse = z.infer<typeof GetMessagesResponse>;

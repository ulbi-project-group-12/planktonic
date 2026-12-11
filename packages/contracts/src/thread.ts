import { z } from 'zod';
import { MessageFieldsSchema, MessageResponse } from './message.js';

/**
 * Thread replies (UL-242, ADR-0003 decision 9). A reply is a message of the root's channel with
 * `parentId` set. It has no channel `seq`: the channel feed, `lastSeq` and unread counts never see
 * it. Its place in the thread is `threadSeq`, gapless from 1 per root. Threads are one level deep:
 * a reply has no replies of its own.
 *
 * Routes, under the root message:
 * - `POST /channels/:channelId/messages/:messageId/replies` with `CreateMessageBody`: idempotent on
 *   `(author, clientMsgId)` like a channel send; `201` with `ThreadReplyResponse`.
 * - `GET /channels/:channelId/messages/:messageId/replies?afterThreadSeq=&limit=`: `GetThreadResponse`.
 * - `PATCH` / `DELETE /channels/:channelId/messages/:messageId/replies/:replyId`: edit (`UpdateMessageBody`)
 *   or soft-delete a reply with the same rules as a channel message; `ThreadReplyResponse`. A deleted
 *   reply keeps its `threadSeq` and still counts in the root's `replyCount`.
 */

/** Per-thread sequence number of a reply, gapless from 1 (`messages.thread_seq`, an `int`). */
export const ThreadSeq = z.number().int().min(1);

export type ThreadSeq = z.infer<typeof ThreadSeq>;

/** Path params of a single reply route. Letter case is kept as sent, as for the other routes. */
export const ThreadReplyParams = z.object({
  channelId: z.uuid(),
  messageId: z.uuid(),
  replyId: z.uuid(),
});

export type ThreadReplyParams = z.infer<typeof ThreadReplyParams>;

/** A thread reply as the API returns it (also the reply `POST` response). */
export const ThreadReplyResponse = MessageFieldsSchema.extend({
  /** The thread's root: a channel message of the same channel. */
  parentId: z.uuid(),
  threadSeq: ThreadSeq,
});

export type ThreadReplyResponse = z.infer<typeof ThreadReplyResponse>;

/** Most replies one thread `GET` returns, and its default page size. */
export const THREAD_PAGE_LIMIT = 100;

/** Largest value of a Postgres `int`, the type of `messages.thread_seq`. */
const THREAD_SEQ_MAX = 2147483647;

/**
 * Query of the thread `GET`. As in `GetMessagesQuery`, every field is a string checked digit by
 * digit, never coerced.
 *
 * - `afterThreadSeq`: only replies with a greater `threadSeq`, oldest first. `"0"` or absent: from
 *   the first reply. A client pages forward, and after a reconnect asks for what it has not seen.
 * - `limit`: page size, `1..THREAD_PAGE_LIMIT`, default `THREAD_PAGE_LIMIT`.
 *
 * Unknown keys are dropped, not rejected.
 */
export const GetThreadQuery = z.object({
  afterThreadSeq: z
    .string()
    .regex(/^(0|[1-9][0-9]*)$/, 'afterThreadSeq must be a non-negative integer')
    .max(10)
    .transform(Number)
    .pipe(z.number().max(THREAD_SEQ_MAX))
    .default(0),
  limit: z
    .string()
    .regex(/^[1-9][0-9]*$/, 'limit must be a positive integer')
    .max(3)
    .transform(Number)
    .pipe(z.number().max(THREAD_PAGE_LIMIT))
    .default(THREAD_PAGE_LIMIT),
});

/** The query as the client writes it (strings), before parsing. */
export type GetThreadQueryInput = z.input<typeof GetThreadQuery>;
/** The parsed query: numbers with their defaults applied. */
export type GetThreadQuery = z.output<typeof GetThreadQuery>;

/**
 * Thread `GET` response: the root (with its `thread` summary, a tombstone if it was deleted) and
 * one page of replies, oldest first. `hasMore`: replies newer than the page exist.
 */
export const GetThreadResponse = z.object({
  root: MessageResponse,
  replies: z.array(ThreadReplyResponse),
  hasMore: z.boolean(),
});

export type GetThreadResponse = z.infer<typeof GetThreadResponse>;

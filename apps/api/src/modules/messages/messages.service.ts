import { Injectable, Optional } from '@nestjs/common';
import {
  type GetMessagesQuery,
  type GetMessagesResponse,
  aroundSplit,
  MESSAGE_DELETED_EVENT,
  MESSAGE_NEW_EVENT,
  MESSAGE_UPDATED_EVENT,
  type MessageAttachment,
  MENTION_NEW_EVENT,
  type MessageResponse,
  mentionedUserIds,
  mentionsHere,
  type MessageTask,
  SCHEDULED_MESSAGES_CHANGED_EVENT,
  THREAD_RECENT_REPLIERS_LIMIT,
  type ThreadReplyResponse,
  type ThreadSummary,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { userRoom } from '../../core/realtime/rooms.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { PushProducer } from '../push/push.producer.js';
import { ReactionsRepository } from '../reactions/reactions.repository.js';
import { TasksRepository } from '../tasks/tasks.repository.js';
import { pullRequestSummary } from '../github/pull-requests/pull-request-message.js';
import {
  type ForwardSnapshot,
  type MentionTarget,
  type MessageMentions,
  type MessageRow,
  MessagesRepository,
} from './messages.repository.js';
import { visibleMessageText } from './support-view.js';

/** The fields a channel message and a thread reply share (UL-242). */
function toFields(row: MessageRow) {
  return {
    id: row.id,
    channelId: row.channelId,
    authorId: row.authorId,
    clientMsgId: row.clientMsgId,
    // The delete empties the stored body too; this keeps a tombstone textless whatever the row says.
    body: row.deletedAt === null ? visibleMessageText(row.kind, row.body) : '',
    createdAt: row.createdAt.toISOString(),
    version: row.version,
    // A tombstone has no edited text to mark: the edit history went with the body.
    editedAt: row.deletedAt === null ? (row.editedAt?.toISOString() ?? null) : null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    // Tombstones from before UL-478 have no deleter: their authors deleted them.
    deletedByModerator:
      row.deletedAt !== null && row.deletedById !== null && row.deletedById !== row.authorId,
    // Only a live forwarded copy carries the field (UL-200); an ordinary message and a tombstone
    // leave it out, so their payloads are exactly what they were before forwarding existed.
    ...(row.deletedAt === null &&
      row.forwardedFromId !== null &&
      row.forwardedChannelId !== null &&
      row.forwardedBody !== null &&
      row.forwardedCreatedAt !== null && {
        forwarded: {
          messageId: row.forwardedFromId,
          channelId: row.forwardedChannelId,
          body: row.forwardedBody,
          createdAt: row.forwardedCreatedAt.toISOString(),
        },
      }),
  };
}

/**
 * A channel message on the wire. The channel routes read roots only (`seq` set, `parent_id` null),
 * and the `messages_thread_shape` CHECK keeps the two together, so a null here is a broken invariant.
 * Without task plaques; pins (UL-248) use it too. Every copy of a channel message the api sends is
 * built here, so the mark of a pull request message (UL-1137) comes from the row itself: a tombstone
 * and a reader without `pullRequest` have it too.
 */
export function toResponse(row: MessageRow): MessageResponse {
  if (row.seq === null) {
    throw new Error(`Message ${row.id} is a thread reply, not a channel message`);
  }
  return {
    ...toFields(row),
    seq: row.seq.toString(),
    ...(row.kind === 'GITHUB' && { isPullRequest: true }),
  };
}

/** A thread reply on the wire (UL-242): `parentId` and `threadSeq` instead of a channel `seq`. */
export function toReplyResponse(row: MessageRow): ThreadReplyResponse {
  if (row.parentId === null || row.threadSeq === null) {
    throw new Error(`Message ${row.id} is a channel message, not a thread reply`);
  }
  return { ...toFields(row), parentId: row.parentId, threadSeq: row.threadSeq };
}

/**
 * Result of `MessagesService.create` (UL-126). Stable shape: UL-127 reads `created` to emit
 * `message:new` only for a fresh insert, never for a retry.
 *
 * - `message`: the canonical stored message; identical for the first request and every retry.
 * - `created`: `true` when this call inserted the row, `false` when a retry with the same
 *   `(authorId, clientMsgId)` found the row an earlier request had already committed.
 */
export interface CreateMessageResult {
  message: MessageResponse;
  created: boolean;
}

@Injectable()
export class MessagesService {
  constructor(
    private readonly repository: MessagesRepository,
    private readonly realtime: RealtimePublisher,
    private readonly access: AccessService,
    private readonly metrics: MetricsService,
    private readonly tasks: TasksRepository,
    private readonly limits: UserRateLimits,
    private readonly reactions: ReactionsRepository,
    // Absent only in unit tests that build the service by hand.
    @Optional() private readonly push?: PushProducer,
  ) {}

  /**
   * Saves a message, idempotently on `(authorId, clientMsgId)`. A retry returns the stored message
   * (even if its `body` differs: the stored one is canonical) and spends no channel `seq`. One
   * exception (UL-1051): when the key went out as a scheduled message with another text, this one was
   * never sent, and the answer is 409, so that the client gives the text back to its author.
   * Throws 404 for a missing channel or one the author cannot read, 403 when a new message may not
   * be sent there (including an archived channel; a retry of a stored message still gets it back),
   * and 409 when the key was already used for another message.
   *
   * Then announces a fresh message to the channel's readers (UL-127, ADR-0006): read after the
   * commit, so a user whose access ended before it gets nothing. The repository's transaction has
   * committed by the time it resolves, so the event never describes a row a rollback undid (no
   * emit inside `$transaction`, STACK §4.3). A retry publishes nothing: the first request did.
   *
   * A fresh send is timed into `message_send_latency_seconds` (UL-174), up to the emit.
   *
   * Mentions (UL-234): the server reads the `<@userId>` tokens of the body; everyone named there
   * except the author who may read the channel gets a `mentions` row in the insert transaction and,
   * after the commit, `mention:new` in their `user:{id}` room if they still read it then. Naming
   * someone who cannot see the channel is not an error: they are skipped, so the send neither
   * fails nor tells the author whether that person can see the channel. `<!here>` mentions every
   * other reader of the channel (UL-235, `mentionsOf`).
   *
   * `inTransaction` (UL-590) runs in the insert's transaction, after the insert, for a caller whose
   * own row must change together with the message. If it throws, the message and its `seq` roll back
   * and the caller gets that error. It does not run for a retry, and it never replaces the access
   * checks.
   */
  async create(
    channelId: string,
    authorId: string,
    clientMsgId: string,
    body: string,
    forward?: ForwardSnapshot,
    attachmentIds: readonly string[] = [],
    inTransaction?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<CreateMessageResult> {
    const endTimer = this.metrics.messageSendLatency.startTimer();
    const channel = await this.access.assertCanRead({ id: authorId }, channelId);
    // A retry is answered before the send permission: the message was accepted when it was
    // allowed, so a lost response stays recoverable after the channel is archived. Only a new
    // insert needs the send permission (and the re-check under row locks in the repository).
    const earlier = await this.repository.findByKey(authorId, clientMsgId);
    if (earlier !== null) {
      return this.retriedSend(earlier, channelId, body);
    }
    // The per-user send limit (UL-417) counts new messages only: a retry of a stored one is
    // answered above, so a lost response stays recoverable however fast the user was sending.
    // Over the limit: 429 with retryAfterMs (and Retry-After, ApiExceptionFilter); nothing stored.
    await this.limits.enforce('message.send', authorId);
    if (!(await this.access.can({ id: authorId }, 'channel.message.send', { channel }))) {
      throw apiError(403, 'message.send_forbidden');
    }
    const mentions = this.mentionsOf(channelId, authorId, body);
    const result = await this.repository.create(
      channelId,
      authorId,
      clientMsgId,
      body,
      (facts) => this.access.canSendMessageFacts(facts),
      inTransaction === undefined
        ? mentions
        : async (tx) => {
            await inTransaction(tx);
            return mentions(tx);
          },
      forward,
      attachmentIds,
    );
    if (result === null) {
      throw apiError(404, 'channel.not_found');
    }
    if (result === 'forbidden') {
      throw apiError(403, 'message.send_forbidden');
    }
    if (result === 'attachment_invalid') {
      throw apiError(400, 'message.attachment_invalid');
    }
    if (!result.created) {
      // A concurrent copy of the same send won the insert.
      return this.retriedSend(result.row, channelId, body);
    }
    const message = await this.attachmentsOf(toResponse(result.row));
    if (result.settledSchedule) {
      this.realtime.publish(userRoom(authorId), SCHEDULED_MESSAGES_CHANGED_EVENT, {
        channelId: message.channelId,
      });
    }
    await this.realtime.publishToChannel(message.channelId, MESSAGE_NEW_EVENT, { message });
    await this.announceMentions(message, result.mentions ?? []);
    // Push to phones (UL-497): queued for the worker without holding the response or the latency
    // metric; messageCreated never rejects.
    void this.push?.messageCreated(message.id);
    // Only here: a retry or a refusal returns or throws above without observing, so they do not
    // pull the quantiles of real sends down (or up).
    endTimer();
    return { message, created: true };
  }

  /**
   * Forwards a message (UL-200): a new message in `targetChannelId` whose body is the note, with an
   * immutable snapshot of the original. The source must be readable and not deleted (404 either
   * way, so nothing about an unreadable channel leaks); the target must be readable (404) and
   * accept the sender's messages (403, as an ordinary send). A message whose original lives in a
   * non-public channel cannot go to a public channel (403 `message.forward_forbidden`): forwarding
   * must not widen who can read it, and neither can a message leave its workspace. Forwarding a forwarded copy forwards its original, so the link
   * always points one step back. A retry of the same `clientMsgId` returns the stored copy.
   */
  async forward(
    sourceChannelId: string,
    messageId: string,
    userId: string,
    request: { targetChannelId: string; clientMsgId: string; note: string },
  ): Promise<CreateMessageResult> {
    const user = { id: userId };
    // A retry after a lost answer gets the stored copy back, even if the original has been deleted
    // or its channel closed since: the forward was allowed when it was made. Reading the target
    // is still required; a key used for something other than a forward is a client bug (409).
    const earlier = await this.repository.findByKey(userId, request.clientMsgId);
    if (earlier !== null) {
      const target = await this.access.assertCanRead(user, request.targetChannelId);
      if (earlier.forwardedFromId === null) throw apiError(409, 'message.client_msg_id_reused');
      return this.retried(earlier, target.id);
    }
    const sourceChannel = await this.access.assertCanRead(user, sourceChannelId);
    const source = await this.repository.findInChannel(sourceChannel.id, messageId.toLowerCase());
    if (source?.deletedAt !== null) {
      throw apiError(404, 'message.not_found');
    }
    const target = await this.access.assertCanRead(user, request.targetChannelId);
    // The link resolves inside the workspace it was made in: no forwarding across workspaces.
    if (target.workspaceId !== sourceChannel.workspaceId) {
      throw apiError(403, 'message.forward_forbidden');
    }

    const snapshot: ForwardSnapshot =
      source.forwardedFromId !== null &&
      source.forwardedChannelId !== null &&
      source.forwardedBody !== null &&
      source.forwardedCreatedAt !== null
        ? {
            fromId: source.forwardedFromId,
            channelId: source.forwardedChannelId,
            body: source.forwardedBody,
            createdAt: source.forwardedCreatedAt,
          }
        : {
            fromId: source.id,
            channelId: sourceChannel.id,
            body: source.body,
            createdAt: source.createdAt,
          };

    if (target.type === 'PUBLIC') {
      // A PUBLIC channel is open to its project's members only, so the text may go to one only if
      // it was already public to that same project: the source and the first original both PUBLIC
      // and in the target's project. Anything else would widen who can read it.
      const origin =
        snapshot.channelId === sourceChannel.id
          ? sourceChannel
          : await this.repository.findChannelScope(snapshot.channelId);
      // A vanished origin is treated as closed: nothing proves the text was public.
      const sameProjectPublic = (channel: { type: string; projectId: string | null } | null) =>
        channel !== null && channel.type === 'PUBLIC' && channel.projectId === target.projectId;
      if (!sameProjectPublic(sourceChannel) || !sameProjectPublic(origin)) {
        throw apiError(403, 'message.forward_forbidden');
      }
    }
    return this.create(target.id, userId, request.clientMsgId, request.note, snapshot);
  }

  /**
   * Who `body` mentions (UL-234, UL-235), decided in the write transaction by the channel's read
   * rule, never the author:
   * - `<@userId>`: that person, `USER`, if they may read the channel; anyone else is skipped;
   * - `<!here>`: every reader of the channel, `HERE`, or `USER` for someone also named.
   *
   * `<!here>` counts every reader, online or not (the rule is in `HERE_MENTION`): a mention stays
   * unread until read, so it must not depend on presence at one instant. A body with neither
   * reads nothing. Thread replies use it too (UL-841).
   */
  mentionsOf(channelId: string, authorId: string, body: string): MessageMentions {
    const author = authorId.toLowerCase();
    const named = mentionedUserIds(body).filter((id) => id !== author);
    const here = mentionsHere(body);
    return async (tx) => {
      if (!here) {
        const readers = await this.access.filterChannelReaders(channelId, named, tx);
        return readers.map((userId) => ({ userId, kind: 'USER' }));
      }
      const byName = new Set(named);
      const readers = await this.access.listChannelReaders(channelId, tx);
      return readers
        .filter((userId) => userId !== author)
        .map((userId) => ({ userId, kind: byName.has(userId) ? 'USER' : 'HERE' }));
    };
  }

  /**
   * `mention:new` to each mentioned user who can still read the channel after the commit (one
   * query; access may have ended since the insert). At most once, like every event: the
   * `mentions` row is the truth, the event only a hint (UL-234). After an edit, only the newly
   * mentioned (UL-235).
   */
  private async announceMentions(
    message: MessageResponse,
    targets: readonly MentionTarget[],
  ): Promise<void> {
    if (targets.length === 0) return;
    const kinds = new Map(targets.map(({ userId, kind }) => [userId, kind]));
    const readers = await this.access.filterChannelReaders(message.channelId, [...kinds.keys()]);
    for (const userId of readers) {
      this.realtime.publish(userRoom(userId), MENTION_NEW_EVENT, {
        channelId: message.channelId,
        messageId: message.id,
        seq: message.seq,
        authorId: message.authorId,
        kind: kinds.get(userId) ?? 'USER',
      });
    }
  }

  /**
   * The stored answer to a retry. A key is per message, so a "retry" into another channel is a
   * client bug, not a retry: 409. The path keeps its letter case (ChannelMessagesParams) and
   * Postgres returns lowercase: compare lowercased. A retry publishes nothing: the first did.
   */
  private async retried(row: MessageRow, channelId: string): Promise<CreateMessageResult> {
    // A thread reply under this key (UL-242) is another message too, not this send's retry.
    if (row.channelId !== channelId.toLowerCase() || row.parentId !== null) {
      throw apiError(409, 'message.client_msg_id_reused');
    }
    const message = await this.attachmentsOf(toResponse(row));
    return { message, created: false };
  }

  /**
   * `retried` for a send of `body`. Only a message that was scheduled is compared, by the text it went
   * out with: that stays known after an edit or a delete in the channel, so a true retry still gets
   * its message. So does a message that says `body` by now: the text is in the channel, and "not sent"
   * would make its author send it twice. For any other message a different `body` is answered as it
   * always was (ADR-0012).
   */
  private async retriedSend(
    row: MessageRow,
    channelId: string,
    body: string,
  ): Promise<CreateMessageResult> {
    if (row.body !== body) {
      const scheduledText = await this.repository.findScheduledText(row);
      if (scheduledText !== null && scheduledText !== body) {
        throw apiError(409, 'message.client_msg_id_reused');
      }
    }
    return this.retried(row, channelId);
  }

  /** One message with its files. */
  private async attachmentsOf(message: MessageResponse): Promise<MessageResponse> {
    return (await this.withAttachments([message]))[0] ?? message;
  }

  /**
   * The messages with their files (UL-263), read in one query for the whole page. A deleted
   * message lists none: its files go with its text. `attachments` is left out when there are
   * none, as the contract allows.
   */
  private async withAttachments(messages: MessageResponse[]): Promise<MessageResponse[]> {
    const active = messages.filter((message) => message.deletedAt === null).map((m) => m.id);
    const rows = await this.repository.findAttachments(active);
    if (rows.length === 0) return messages;
    const byMessage = new Map<string, MessageAttachment[]>();
    for (const { messageId, ...attachment } of rows) {
      const list = byMessage.get(messageId) ?? [];
      list.push(attachment);
      byMessage.set(messageId, list);
    }
    return messages.map((message) => {
      const attachments = byMessage.get(message.id);
      return attachments === undefined ? message : { ...message, attachments };
    });
  }

  /**
   * One page of the channel's messages, oldest first (UL-130/UL-183). With `afterSeq`, the first
   * `limit` after it; with `beforeSeq`, the newest `limit` before it; without either, the newest
   * `limit`. One row past the page is read to set `hasMore` in the direction being walked without a
   * count query. A channel the reader cannot see is "not found" (ADR-0002 §0).
   *
   * `aroundMessageId` (UL-861) answers what `aroundSeq` answers for that message's seq. The id is
   * looked up only after the channel check and only inside this channel, so an id from elsewhere, a
   * thread reply and an unknown id give one and the same 404: no hint that the message exists.
   */
  async list(
    channelId: string,
    userId: string,
    query: GetMessagesQuery,
  ): Promise<GetMessagesResponse> {
    const user = { id: userId };
    await this.access.assertCanRead(user, channelId);
    const { afterSeq, beforeSeq, aroundSeq, aroundMessageId, limit } = query;
    if (aroundMessageId !== undefined) {
      const target = await this.repository.findInChannel(channelId, aroundMessageId);
      // A channel message always has a `seq`; the column is nullable for thread replies only.
      const seq = target?.seq ?? null;
      if (seq === null) throw apiError(404, 'message.not_found');
      return this.listAround(channelId, seq, limit, user);
    }
    if (aroundSeq !== undefined) {
      return this.listAround(channelId, BigInt(aroundSeq), limit, user);
    }
    const take = limit + 1;
    let rows: MessageRow[];
    let page: MessageRow[];
    if (beforeSeq !== undefined) {
      rows = await this.repository.findBefore(channelId, BigInt(beforeSeq), take);
      // Oldest first, so the extra row (the oldest) is the first one.
      page = rows.length > limit ? rows.slice(1) : rows;
    } else if (afterSeq === undefined) {
      rows = await this.repository.findLatest(channelId, take);
      // Oldest first, so the extra row (the oldest) is the first one.
      page = rows.length > limit ? rows.slice(1) : rows;
    } else {
      rows = await this.repository.findAfter(channelId, BigInt(afterSeq), take);
      page = rows.length > limit ? rows.slice(0, limit) : rows;
    }
    return { messages: await this.present(page, user), hasMore: rows.length > limit };
  }

  /**
   * Channel messages as the reader sees them: with their files (UL-263), their task plaques
   * (UL-284), their reaction chips (UL-246), the pull request they are about (UL-330) and, on roots
   * with replies, the thread summary (UL-242). Also the root of the thread `GET`.
   */
  async present(rows: MessageRow[], user: { id: string }): Promise<MessageResponse[]> {
    const messages = await this.withPullRequests(
      rows,
      await this.withReactions(
        await this.withAttachments(await this.withTasks(rows, user, toResponse)),
        user.id,
      ),
      user,
    );
    const summaries = await this.threadSummaries(rows);
    if (summaries.size === 0) return messages;
    return messages.map((message) => {
      const thread = summaries.get(message.id);
      return thread === undefined ? message : { ...message, thread };
    });
  }

  /**
   * The thread summary of every root in `rows` that has replies, by root id (UL-242): its counters
   * and its newest distinct live repliers, read for all roots in one query. Also the summary a
   * `thread:reply:new` event carries (UL-245).
   */
  async threadSummaries(rows: readonly MessageRow[]): Promise<Map<string, ThreadSummary>> {
    const summaries = new Map<string, ThreadSummary>();
    const roots = rows.filter((row) => row.replyCount > 0 && row.lastReplyAt !== null);
    if (roots.length === 0) return summaries;
    const repliers = await this.repository.findRecentRepliers(
      roots.map((row) => row.id),
      THREAD_RECENT_REPLIERS_LIMIT,
    );
    const repliersByRoot = new Map<string, string[]>();
    for (const { parent_id, author_id } of repliers) {
      const ids = repliersByRoot.get(parent_id) ?? [];
      ids.push(author_id);
      repliersByRoot.set(parent_id, ids);
    }
    for (const row of roots) {
      if (row.lastReplyAt === null) continue;
      summaries.set(row.id, {
        replyCount: row.replyCount,
        lastReplyAt: row.lastReplyAt.toISOString(),
        recentReplierIds: repliersByRoot.get(row.id) ?? [],
      });
    }
    return summaries;
  }

  /**
   * The page with its reaction chips (UL-246), summarised for the reader in one grouped query for
   * the whole page. A tombstone shows no chips: what was reacted to is gone.
   */
  private async withReactions(
    messages: MessageResponse[],
    userId: string,
  ): Promise<MessageResponse[]> {
    const active = messages.filter((message) => message.deletedAt === null);
    const byMessage = await this.reactions.summarize(
      active.map((message) => message.id),
      userId,
    );
    if (byMessage.size === 0) return messages;
    return messages.map((message) => {
      const reactions = message.deletedAt === null ? byMessage.get(message.id) : undefined;
      return reactions === undefined ? message : { ...message, reactions };
    });
  }

  /**
   * The page with the pull requests of its GITHUB messages (UL-330), read for the whole page at once
   * and only when it has any; none on a tombstone. Repository data, so the one rule decides
   * (ADR-0011): a support session gets nothing. What is shown is read again after it has decided, as
   * the notification channel may have changed in between and this one may be a former one by now.
   */
  private async withPullRequests(
    rows: readonly MessageRow[],
    messages: MessageResponse[],
    user: { id: string },
  ): Promise<MessageResponse[]> {
    const ids = rows
      .filter((row) => row.kind === 'GITHUB' && row.deletedAt === null)
      .map(({ id }) => id);
    if (ids.length === 0) return messages;
    const found = await this.repository.findPullRequests(ids);
    const visible = new Map<string, boolean>();
    for (const { projectRepoId } of found.values()) {
      if (!visible.has(projectRepoId)) {
        visible.set(projectRepoId, await this.access.canSeeRepo(user, projectRepoId));
      }
    }
    if (![...visible.values()].includes(true)) return messages;
    const current = await this.repository.findPullRequests(ids);
    return messages.map((message) => {
      const row = current.get(message.id);
      return row === undefined || !visible.get(row.projectRepoId)
        ? message
        : { ...message, pullRequest: pullRequestSummary(row) };
    });
  }

  /**
   * A window around `aroundSeq` (UL-233): the newest `before` messages older than it and the first
   * `after` from it onwards, each read one row long to set its own `hasMore` flag. Both halves use
   * the `(channel_id, seq)` index, so a window deep in a long channel costs the same as the tail.
   */
  private async listAround(
    channelId: string,
    aroundSeq: bigint,
    limit: number,
    user: { id: string },
  ): Promise<GetMessagesResponse> {
    const { before, after } = aroundSplit(limit);
    const [older, newer] = await Promise.all([
      this.repository.findBefore(channelId, aroundSeq, before + 1),
      this.repository.findAfter(channelId, aroundSeq - 1n, after + 1),
    ]);
    // `older` is oldest first, so its extra row (the oldest) is the first one; `newer`'s is the last.
    const page = [
      ...(older.length > before ? older.slice(1) : older),
      ...(newer.length > after ? newer.slice(0, after) : newer),
    ];
    return {
      messages: await this.present(page, user),
      hasMore: older.length > before,
      hasMoreAfter: newer.length > after,
    };
  }

  /**
   * The page rows with their task plaques attached (UL-284). One batch query reads every task
   * sourced from the page — a plaque per message must not cost a query per message. Then the
   * access filter: a task whose project the reader cannot read is dropped entirely, key and
   * title alike, exactly as hidden as the project itself. The projects of one page are few
   * (usually one), so the per-project `project.task.read` checks stay a handful of queries in
   * the worst case and typically one. `present` turns a row into its wire shape: a channel
   * message, or a thread reply for the thread `GET` (UL-242).
   */
  async withTasks<T extends { id: string; tasks?: MessageTask[] }>(
    rows: MessageRow[],
    user: { id: string },
    present: (row: MessageRow) => T,
  ): Promise<T[]> {
    const messages = rows.map(present);
    const tasks = await this.tasks.findBySourceMessages(rows.map((row) => row.id));
    if (tasks.length === 0) return messages;
    const readableProjects = new Map<string, boolean>();
    for (const task of tasks) {
      if (!readableProjects.has(task.projectId)) {
        readableProjects.set(
          task.projectId,
          await this.access.can(user, 'project.task.read', {
            workspaceId: task.project.workspaceId,
            projectId: task.projectId,
          }),
        );
      }
    }
    const byMessage = new Map<string, MessageTask[]>();
    for (const task of tasks) {
      if (!readableProjects.get(task.projectId)) continue;
      if (task.sourceMessageId === null) continue;
      const plaques = byMessage.get(task.sourceMessageId) ?? [];
      plaques.push({
        key: `${task.project.key}-${String(task.number)}`,
        projectKey: task.project.key,
        title: task.title,
        status: task.column.category,
      });
      byMessage.set(task.sourceMessageId, plaques);
    }
    return messages.map((message) => {
      const plaques = byMessage.get(message.id);
      return plaques === undefined ? message : { ...message, tasks: plaques };
    });
  }

  /**
   * Edits one of the caller's own messages, atomically on the `version` the client read.
   * A missing or inaccessible channel is `404` (also when read access ends mid-request); a readable
   * channel that is archived or the caller cannot write to is `403 message.edit_forbidden`. A message that does not exist, belongs to someone else, or
   * was edited concurrently is classified into `404`, `403` and `409` respectively.
   *
   * The edit re-syncs the message's mentions to the new text in its transaction (UL-235) and, after
   * the commit, sends `mention:new` only to the people it newly mentions.
   *
   * Over the per-user edit limit (UL-388) the answer is `429`, and nothing is stored.
   */
  async update(
    channelId: string,
    messageId: string,
    userId: string,
    body: string,
    version: number,
  ): Promise<MessageResponse> {
    const user = { id: userId };
    const channel = await this.access.assertCanRead(user, channelId);
    if (!(await this.access.can(user, 'channel.message.send', { channel }))) {
      // Read access may have ended since `assertCanRead`: then the message is no longer visible to
      // the caller, which is `404` like any inaccessible message, not a refused write.
      if (!(await this.access.can(user, 'channel.read', { channel }))) {
        throw apiError(404, 'message.not_found');
      }
      throw apiError(403, 'message.edit_forbidden');
    }
    await this.limits.enforce('message.edit', userId);
    const result = await this.repository.update(
      channelId,
      messageId,
      userId,
      body,
      version,
      {
        canRead: (facts) => this.access.canReadChannelFacts(facts),
        canSend: (facts) => this.access.canSendMessageFacts(facts),
      },
      null,
      this.mentionsOf(channelId, userId, body),
    );
    if (result === 'not_found') throw apiError(404, 'message.not_found');
    if (result === 'forbidden') throw apiError(403, 'message.edit_forbidden');
    if (result === 'conflict') throw apiError(409, 'message.version_conflict');
    // An edit changes the text only: the event carries the files, so clients keep showing them.
    const message = await this.attachmentsOf(toResponse(result));
    await this.realtime.publishToChannel(message.channelId, MESSAGE_UPDATED_EVENT, { message });
    await this.announceMentions(message, result.newMentions ?? []);
    return message;
  }

  /**
   * Soft-deletes one of the caller's own messages (UL-196), or, for a moderator (the channel's
   * managers, or a workspace `OWNER`/`ADMIN` in a DM or group; ADR-0002 §7), anyone's message in a
   * channel they can read (UL-478; the tombstone then has `deletedByModerator: true`).
   * Missing/inaccessible channel or message is `404` (admin rights do not widen reading); an
   * archived channel or someone else's message without a moderator role is
   * `403 message.delete_forbidden`. A `DM` whose peer left still allows deleting (ADR-0002 §7).
   * Read access lost after `assertCanRead` is caught by the locked re-check in the repository.
   * The message's mentions go in the same transaction (UL-235), so it drops out of every mention
   * counter.
   */
  async delete(channelId: string, messageId: string, userId: string): Promise<MessageResponse> {
    const user = { id: userId };
    const channel = await this.access.assertCanRead(user, channelId);
    if (channel.archivedAt !== null) {
      throw apiError(403, 'message.delete_forbidden');
    }
    const result = await this.repository.delete(channelId, messageId, userId, {
      canRead: (facts) => this.access.canReadChannelFacts(facts),
      canDelete: (facts) => this.access.canDeleteMessageFacts(facts),
      canModerate: (facts) => this.access.canModerateMessageFacts(facts),
    });
    if (result === 'not_found') throw apiError(404, 'message.not_found');
    if (result === 'forbidden') throw apiError(403, 'message.delete_forbidden');
    const message = toResponse(result);
    await this.realtime.publishToChannel(message.channelId, MESSAGE_DELETED_EVENT, { message });
    return message;
  }
}

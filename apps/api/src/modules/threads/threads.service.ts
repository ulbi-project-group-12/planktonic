import { Injectable, Logger } from '@nestjs/common';
import {
  type GetThreadQuery,
  type GetThreadResponse,
  THREAD_REPLY_DELETED_EVENT,
  THREAD_REPLY_NEW_EVENT,
  THREAD_REPLY_UPDATED_EVENT,
  type ThreadReplyResponse,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import type { MessageRow } from '../messages/messages.repository.js';
import { MessagesRepository } from '../messages/messages.repository.js';
import { MessagesService, toReplyResponse } from '../messages/messages.service.js';
import { ThreadsRepository } from './threads.repository.js';

/** Result of `ThreadsService.reply`: `created` is false for a retry (no event will be sent for it). */
export interface CreateReplyResult {
  reply: ThreadReplyResponse;
  created: boolean;
}

/**
 * Thread replies (UL-242). A reply lives in the root's channel, so every access decision is the
 * channel's, through `AccessService`: reading a thread is `channel.read`, replying is
 * `channel.message.send`; editing and deleting a reply follow the channel message rules. Every
 * committed change is published to the channel's readers after the commit (UL-245):
 * `thread:reply:new` with the root's summary, `thread:reply:updated`, `thread:reply:deleted`.
 *
 * Mentions (UL-841) follow the channel message rules: rows and notifications for the named people
 * who may read the channel, re-synced by an edit, removed by a delete. There is no `mention:new`
 * for a reply: that event raises the channel's mention badge, which counts channel messages only.
 */
@Injectable()
export class ThreadsService {
  private readonly logger = new Logger(ThreadsService.name);

  constructor(
    private readonly repository: ThreadsRepository,
    private readonly messages: MessagesRepository,
    private readonly messagesService: MessagesService,
    private readonly access: AccessService,
    private readonly realtime: RealtimePublisher,
    private readonly limits: UserRateLimits,
  ) {}

  /**
   * Posts a reply to the root `rootId`, idempotently on `(authorId, clientMsgId)` like a channel
   * send. A missing or unreadable channel is `404 channel.not_found`; a missing root is
   * `404 message.not_found`; a send the author may not make (archived channel, no write access) is
   * `403 message.send_forbidden`; a reply to a reply is `409 thread.nested_reply`; a key already
   * used for another message is `409 message.client_msg_id_reused`.
   *
   * A deleted root still takes replies: its thread outlives it, as the thread `GET` shows.
   */
  async reply(
    channelId: string,
    rootId: string,
    authorId: string,
    clientMsgId: string,
    body: string,
  ): Promise<CreateReplyResult> {
    const user = { id: authorId };
    const channel = await this.access.assertCanRead(user, channelId);
    // A retry is answered before the send permission, as for a channel send (UL-126).
    const earlier = await this.messages.findByKey(authorId, clientMsgId);
    if (earlier !== null) return this.retried(earlier, channelId, rootId);
    // A reply is a message send: the same per-user limit as a channel send (UL-417), after the
    // retry so a lost response stays recoverable however fast the user was sending.
    await this.limits.enforce('message.send', authorId);
    if (!(await this.access.can(user, 'channel.message.send', { channel }))) {
      throw apiError(403, 'message.send_forbidden');
    }
    const result = await this.repository.createReply(
      channelId,
      rootId,
      authorId,
      clientMsgId,
      body,
      (facts) => this.access.canSendMessageFacts(facts),
      this.messagesService.mentionsOf(channelId, authorId, body),
    );
    if (result === 'missing') throw apiError(404, 'channel.not_found');
    if (result === 'forbidden') throw apiError(403, 'message.send_forbidden');
    if (result === 'root_not_found') throw apiError(404, 'message.not_found');
    if (result === 'nested') throw apiError(409, 'thread.nested_reply');
    if (!result.created) return this.retried(result.row, channelId, rootId);
    const reply = toReplyResponse(result.row);
    await this.announceReply(reply);
    return { reply, created: true };
  }

  /**
   * `thread:reply:new` for a committed reply, with the root's summary read after the commit. A
   * later reply may have committed in between: its count is then in this summary already, and the
   * client keeps the summary with the greater `replyCount`, so the order of delivery does not
   * matter. A root gone by now (it cannot be hard-deleted, but be safe) publishes nothing.
   */
  async announceReply(reply: ThreadReplyResponse): Promise<void> {
    // The reply is committed: a failed read here must not turn its POST into a 500, since the
    // retry would be answered from the stored row and publish nothing. Delivery is at most once
    // anyway; clients catch up on reconnect and on a threadSeq gap.
    try {
      const root = await this.repository.findRoot(reply.channelId, reply.parentId);
      if (root === null) return;
      const thread = (await this.messagesService.threadSummaries([root])).get(root.id);
      if (thread === undefined) return;
      await this.realtime.publishToChannel(reply.channelId, THREAD_REPLY_NEW_EVENT, {
        reply,
        thread,
      });
    } catch (error) {
      this.logger.error(
        `Failed to announce reply ${reply.id}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /**
   * The stored answer to a retry. A key is per message: the same key in another channel, under
   * another root, or used for a channel message is a client bug, `409`, never another message's body.
   */
  private retried(row: MessageRow, channelId: string, rootId: string): CreateReplyResult {
    if (row.channelId !== channelId.toLowerCase() || row.parentId !== rootId.toLowerCase()) {
      throw apiError(409, 'message.client_msg_id_reused');
    }
    return { reply: toReplyResponse(row), created: false };
  }

  /**
   * Edits one of the caller's own replies under `rootId`, atomically on `version`, with the same
   * access rules and answers as a channel message edit (`MessagesService.update`): `404` for an
   * unreadable channel or a reply that is not under this root, `403 message.edit_forbidden`, `409`
   * on a stale version, `429` over the edit limit that both share.
   */
  async update(
    channelId: string,
    rootId: string,
    replyId: string,
    userId: string,
    body: string,
    version: number,
  ): Promise<ThreadReplyResponse> {
    const user = { id: userId };
    const channel = await this.access.assertCanRead(user, channelId);
    if (!(await this.access.can(user, 'channel.message.send', { channel }))) {
      if (!(await this.access.can(user, 'channel.read', { channel }))) {
        throw apiError(404, 'message.not_found');
      }
      throw apiError(403, 'message.edit_forbidden');
    }
    await this.limits.enforce('message.edit', userId);
    const result = await this.messages.update(
      channelId,
      replyId,
      userId,
      body,
      version,
      {
        canRead: (facts) => this.access.canReadChannelFacts(facts),
        canSend: (facts) => this.access.canSendMessageFacts(facts),
      },
      rootId,
      this.messagesService.mentionsOf(channelId, userId, body),
    );
    if (result === 'not_found') throw apiError(404, 'message.not_found');
    if (result === 'forbidden') throw apiError(403, 'message.edit_forbidden');
    if (result === 'conflict') throw apiError(409, 'message.version_conflict');
    const reply = toReplyResponse(result);
    await this.realtime.publishToChannel(reply.channelId, THREAD_REPLY_UPDATED_EVENT, { reply });
    return reply;
  }

  /**
   * Soft-deletes a reply under `rootId`: the caller's own, or anyone's for a moderator, with the
   * rules of a channel message delete (`MessagesService.delete`, UL-196/UL-478). The tombstone keeps
   * its `threadSeq`, and the root's `replyCount` does not go down: it counts issued numbers.
   */
  async delete(
    channelId: string,
    rootId: string,
    replyId: string,
    userId: string,
  ): Promise<ThreadReplyResponse> {
    const user = { id: userId };
    const channel = await this.access.assertCanRead(user, channelId);
    if (channel.archivedAt !== null) throw apiError(403, 'message.delete_forbidden');
    const result = await this.messages.delete(
      channelId,
      replyId,
      userId,
      {
        canRead: (facts) => this.access.canReadChannelFacts(facts),
        canDelete: (facts) => this.access.canDeleteMessageFacts(facts),
        canModerate: (facts) => this.access.canModerateMessageFacts(facts),
      },
      rootId,
    );
    if (result === 'not_found') throw apiError(404, 'message.not_found');
    if (result === 'forbidden') throw apiError(403, 'message.delete_forbidden');
    const reply = toReplyResponse(result);
    await this.realtime.publishToChannel(reply.channelId, THREAD_REPLY_DELETED_EVENT, { reply });
    return reply;
  }

  /**
   * The root with its thread summary and one page of replies, oldest first, from
   * `afterThreadSeq`. One row past the page is read to set `hasMore`. An unreadable channel is
   * `404 channel.not_found`; a root that is not a channel message of this channel (missing, in
   * another channel, or a reply) is `404 message.not_found`.
   */
  async list(channelId: string, rootId: string, userId: string, query: GetThreadQuery) {
    const user = { id: userId };
    await this.access.assertCanRead(user, channelId);
    const root = await this.repository.findRoot(channelId, rootId);
    if (root === null) throw apiError(404, 'message.not_found');
    const { afterThreadSeq, limit } = query;
    const rows = await this.repository.findReplies(root.id, afterThreadSeq, limit + 1);
    const page = rows.slice(0, limit);
    const [presentedRoot] = await this.messagesService.present([root], user);
    if (presentedRoot === undefined) throw new Error(`Root ${root.id} vanished while presenting`);
    const response: GetThreadResponse = {
      root: presentedRoot,
      replies: await this.messagesService.withTasks(page, user, toReplyResponse),
      hasMore: rows.length > limit,
    };
    return response;
  }
}

import { Injectable } from '@nestjs/common';
import {
  type GetMessagesQuery,
  type GetMessagesResponse,
  MENTION_NEW_EVENT,
  MESSAGE_DELETED_EVENT,
  MESSAGE_NEW_EVENT,
  MESSAGE_UPDATED_EVENT,
  type MessageResponse,
  type MentionKind,
  type MessageTask,
  mentionsHere,
  parseUserMentionIds,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { userRoom } from '../../core/realtime/rooms.js';
import { TasksRepository } from '../tasks/tasks.repository.js';
import {
  type MentionTarget,
  type MessageRow,
  MessagesRepository,
  type ResolveMentions,
} from './messages.repository.js';

function toResponse(row: MessageRow): MessageResponse {
  return {
    id: row.id,
    seq: row.seq.toString(),
    channelId: row.channelId,
    authorId: row.authorId,
    clientMsgId: row.clientMsgId,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
    version: row.version,
    // A tombstone has no edited text to mark: the edit history went with the body.
    editedAt: row.deletedAt === null ? (row.editedAt?.toISOString() ?? null) : null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    // Tombstones from before UL-478 have no deleter: their authors deleted them.
    deletedByModerator:
      row.deletedAt !== null && row.deletedById !== null && row.deletedById !== row.authorId,
  };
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
  ) {}

  /**
   * Saves a message, idempotently on `(authorId, clientMsgId)`. A retry returns the stored message
   * (even if its `body` differs: the stored one is canonical) and spends no channel `seq`.
   * Throws 404 for a missing channel or one the author cannot read, 403 when a new message may not
   * be sent there (including an archived channel; a retry of a stored message still gets it back),
   * and 409 when the key was already used in another channel.
   *
   * Then announces a fresh message to the channel's readers (UL-127, ADR-0006): read after the
   * commit, so a user whose access ended before it gets nothing. The repository's transaction has
   * committed by the time it resolves, so the event never describes a row a rollback undid (no
   * emit inside `$transaction`, STACK §4.3). A retry publishes nothing: the first request did.
   *
   * Mentions (UL-234, UL-235) are the server's decision (`mentionResolver`). Their `mentions` rows commit with the message; after the commit each mentioned person
   * gets `mention:new` in `user:{id}`, a live hint only (the row is the truth).
   *
   * A fresh send is timed into `message_send_latency_seconds` (UL-174), up to the emit.
   */
  async create(
    channelId: string,
    authorId: string,
    clientMsgId: string,
    body: string,
  ): Promise<CreateMessageResult> {
    const endTimer = this.metrics.messageSendLatency.startTimer();
    const channel = await this.access.assertCanRead({ id: authorId }, channelId);
    // A retry is answered before the send permission: the message was accepted when it was
    // allowed, so a lost response stays recoverable after the channel is archived. Only a new
    // insert needs the send permission (and the re-check under row locks in the repository).
    const earlier = await this.repository.findByKey(authorId, clientMsgId);
    if (earlier !== null) {
      return this.retried(earlier, channelId);
    }
    if (!(await this.access.can({ id: authorId }, 'channel.message.send', { channel }))) {
      throw apiError(403, 'message.send_forbidden');
    }
    const result = await this.repository.create(
      channelId,
      authorId,
      clientMsgId,
      body,
      (facts) => this.access.canSendMessageFacts(facts),
      this.mentionResolver(authorId, body),
    );
    if (result === null) {
      throw apiError(404, 'channel.not_found');
    }
    if (result === 'forbidden') {
      throw apiError(403, 'message.send_forbidden');
    }
    if (!result.created) {
      // A concurrent copy of the same send won the insert.
      return this.retried(result.row, channelId);
    }
    const message = toResponse(result.row);
    await this.realtime.publishToChannel(message.channelId, MESSAGE_NEW_EVENT, { message });
    this.announceMentions(result.mentioned ?? [], message);
    // Only here: a retry or a refusal returns or throws above without observing, so they do not
    // pull the quantiles of real sends down (or up).
    endTimer();
    return { message, created: true };
  }

  /**
   * Who `body` mentions, decided inside the write transaction (UL-234, UL-235): each `<@userId>`
   * who may read the channel (`user`), and with `<!here>` every other reader (`here`); never the
   * author, and nobody who may not read the channel — skipped silently, so the author learns
   * nothing about who can see it. With no mention in the body it asks nothing and returns none.
   */
  private mentionResolver(authorId: string, body: string): ResolveMentions {
    const author = authorId.toLowerCase();
    const userIds = parseUserMentionIds(body).filter((id) => id !== author);
    const here = mentionsHere(body);
    return async (tx, channelId) => {
      const direct = await this.access.channelReadersAmong(channelId, userIds, tx);
      const targets: MentionTarget[] = direct.map((userId) => ({ userId, kind: 'USER' }));
      if (here) {
        const named = new Set(direct);
        for (const userId of await this.access.channelReaders(channelId, tx)) {
          if (userId !== author && !named.has(userId)) targets.push({ userId, kind: 'HERE' });
        }
      }
      return targets;
    };
  }

  /** `mention:new` to each target's `user:{id}` room, after the commit (a live hint only). */
  private announceMentions(targets: readonly MentionTarget[], message: MessageResponse): void {
    for (const { userId, kind } of targets) {
      this.realtime.publish(userRoom(userId), MENTION_NEW_EVENT, {
        kind: kind.toLowerCase() as MentionKind,
        message,
      });
    }
  }

  /**
   * The stored answer to a retry. A key is per message, so a "retry" into another channel is a
   * client bug, not a retry: 409. The path keeps its letter case (ChannelMessagesParams) and
   * Postgres returns lowercase: compare lowercased. A retry publishes nothing: the first did.
   */
  private retried(row: MessageRow, channelId: string): CreateMessageResult {
    if (row.channelId !== channelId.toLowerCase()) {
      throw apiError(409, 'message.client_msg_id_reused');
    }
    return { message: toResponse(row), created: false };
  }

  /**
   * One page of the channel's messages, oldest first (UL-130/UL-183). With `afterSeq`, the first
   * `limit` after it; with `beforeSeq`, the newest `limit` before it; without either, the newest
   * `limit`. One row past the page is read to set `hasMore` in the direction being walked without a
   * count query. A channel the reader cannot see is "not found" (ADR-0002 §0).
   */
  async list(
    channelId: string,
    userId: string,
    query: GetMessagesQuery,
  ): Promise<GetMessagesResponse> {
    const user = { id: userId };
    await this.access.assertCanRead(user, channelId);
    const { afterSeq, beforeSeq, limit } = query;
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
    return { messages: await this.withTasks(page, user), hasMore: rows.length > limit };
  }

  /**
   * The page rows with their task plaques attached (UL-284). One batch query reads every task
   * sourced from the page — a plaque per message must not cost a query per message. Then the
   * access filter: a task whose project the reader cannot read is dropped entirely, key and
   * title alike, exactly as hidden as the project itself. The projects of one page are few
   * (usually one), so the per-project `project.task.read` checks stay a handful of queries in
   * the worst case and typically one.
   */
  private async withTasks(rows: MessageRow[], user: { id: string }): Promise<MessageResponse[]> {
    const messages = rows.map(toResponse);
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
   * Edits one of the caller's own messages, atomically on the `version` the client read. Its
   * mentions are recomputed from the new body in the same transaction (UL-235): rows of people no
   * longer mentioned go, new ones are added, and only the newly mentioned get `mention:new`.
   * A missing or inaccessible channel is `404` (also when read access ends mid-request); a readable
   * channel that is archived or the caller cannot write to is `403 message.edit_forbidden`. A message that does not exist, belongs to someone else, or
   * was edited concurrently is classified into `404`, `403` and `409` respectively.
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
      this.mentionResolver(userId, body),
    );
    if (result === 'not_found') throw apiError(404, 'message.not_found');
    if (result === 'forbidden') throw apiError(403, 'message.edit_forbidden');
    if (result === 'conflict') throw apiError(409, 'message.version_conflict');
    const message = toResponse(result.row);
    await this.realtime.publishToChannel(message.channelId, MESSAGE_UPDATED_EVENT, { message });
    this.announceMentions(result.addedMentions, message);
    return message;
  }

  /**
   * Soft-deletes one of the caller's own messages (UL-196), removing its mentions in the same
   * transaction (UL-235), or, for a moderator (the channel's
   * managers, or a workspace `OWNER`/`ADMIN` in a DM or group; ADR-0002 §7), anyone's message in a
   * channel they can read (UL-478; the tombstone then has `deletedByModerator: true`).
   * Missing/inaccessible channel or message is `404` (admin rights do not widen reading); an
   * archived channel or someone else's message without a moderator role is
   * `403 message.delete_forbidden`. A `DM` whose peer left still allows deleting (ADR-0002 §7).
   * Read access lost after `assertCanRead` is caught by the locked re-check in the repository.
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

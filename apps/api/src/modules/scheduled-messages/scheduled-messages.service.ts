import { HttpException, Injectable } from '@nestjs/common';
import {
  type CreateScheduledMessageBody,
  type ErrorCode,
  isErrorCode,
  type MessageResponse,
  SCHEDULED_MESSAGE_MAX_DAYS_AHEAD,
  SCHEDULED_MESSAGES_PENDING_MAX,
  type ScheduledMessageResponse,
  type UpdateScheduledMessageBody,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import { ScheduledMessageQueue } from './scheduled-message-queue.js';
import { ScheduledMessageSender } from './scheduled-message-sender.js';
import {
  type ScheduledChangeRefusal,
  type ScheduledMessageRow,
  ScheduledMessagesRepository,
} from './scheduled-messages.repository.js';

const MAX_AHEAD_MS = SCHEDULED_MESSAGE_MAX_DAYS_AHEAD * 24 * 60 * 60 * 1000;

export function toScheduledResponse(row: ScheduledMessageRow): ScheduledMessageResponse {
  const failureCode =
    row.failureCode !== null && isErrorCode(row.failureCode) ? row.failureCode : null;
  return {
    id: row.id,
    channelId: row.channelId,
    clientMsgId: row.clientMsgId,
    body: row.body,
    sendAt: row.sendAt.toISOString(),
    status:
      row.status === 'FAILED'
        ? 'failed'
        : row.status === 'SENDING'
          ? 'sending'
          : row.status === 'SENT'
            ? 'sent'
            : 'pending',
    failureCode: row.status === 'FAILED' ? failureCode : null,
    createdAt: row.createdAt.toISOString(),
  };
}

function refused(reason: ScheduledChangeRefusal): never {
  if (reason === 'sending') throw apiError(409, 'scheduled_message.sending');
  throw apiError(404, 'scheduled_message.not_found');
}

/**
 * The author's scheduled messages (UL-201). Only the author ever sees or changes one. The worker
 * sends them (ScheduledMessagesProcessor); here they are stored, listed, edited, moved, sent now
 * and deleted, and every change re-queues the new version.
 */
@Injectable()
export class ScheduledMessagesService {
  constructor(
    private readonly repository: ScheduledMessagesRepository,
    private readonly queue: ScheduledMessageQueue,
    private readonly sender: ScheduledMessageSender,
    private readonly access: AccessService,
    private readonly limits: UserRateLimits,
  ) {}

  /**
   * Schedules a message. The send permission is checked now too, so the author learns at once
   * that the channel is archived or closed to them, but it is checked again when it is sent.
   * Idempotent on `clientMsgId`: a retry returns the stored one. When the key is a message of the
   * channel already, it comes back sent or failed, and waits for nothing (UL-1051).
   */
  async create(
    channelId: string,
    authorId: string,
    input: CreateScheduledMessageBody,
    now = new Date(),
  ): Promise<ScheduledMessageResponse> {
    const user = { id: authorId };
    const channel = await this.access.assertCanRead(user, channelId);
    if (!(await this.access.can(user, 'channel.message.send', { channel }))) {
      throw apiError(403, 'message.send_forbidden');
    }
    // A retry gets what the first request stored, even once its time has passed: the time is
    // checked only for a new one.
    const stored = await this.repository.findByKey(authorId, input.clientMsgId);
    if (stored !== null) return this.retried(stored, channelId);
    const sendAt = this.validSendAt(input.sendAt, now);
    // Only a new one counts (UL-920): a retry of a stored one is answered above, and a request
    // refused for its time costs nothing (the web asks about a lost answer that way, UL-1039).
    try {
      await this.limits.enforce('schedule', authorId);
    } catch (error) {
      // A copy of this request may have stored it since the lookup above.
      const won = await this.repository.findByKey(authorId, input.clientMsgId);
      if (won !== null) return this.retried(won, channelId);
      throw error;
    }
    const result = await this.repository.create({
      channelId,
      authorId,
      clientMsgId: input.clientMsgId,
      body: input.body,
      sendAt,
    });
    if (result === 'limit') {
      throw apiError(409, 'scheduled_message.limit_reached', {
        params: { maximum: SCHEDULED_MESSAGES_PENDING_MAX },
      });
    }
    const { row, created } = result;
    if (!created) return this.retried(row, channelId);
    if (row.status === 'PENDING') await this.queue.enqueueOrLeaveToSweep(row);
    this.sender.notify(row);
    return toScheduledResponse(row);
  }

  /** A create retried under a stored key: that row, queued again in case Redis lost its job. */
  private async retried(
    row: ScheduledMessageRow,
    channelId: string,
  ): Promise<ScheduledMessageResponse> {
    if (row.channelId !== channelId.toLowerCase()) {
      throw apiError(409, 'message.client_msg_id_reused');
    }
    if (row.status === 'PENDING') {
      await this.queue.enqueueOrLeaveToSweep(row);
    }
    return toScheduledResponse(row);
  }

  async list(authorId: string, channelId?: string): Promise<ScheduledMessageResponse[]> {
    const rows = await this.repository.listOwn(authorId, channelId);
    return rows.map(toScheduledResponse);
  }

  /** Edits the text and/or moves the time; a moved failed message goes back in the queue. */
  async update(
    id: string,
    authorId: string,
    input: UpdateScheduledMessageBody,
    now = new Date(),
  ): Promise<ScheduledMessageResponse> {
    const sendAt = input.sendAt === undefined ? undefined : this.validSendAt(input.sendAt, now);
    const result = await this.repository.update(id, authorId, {
      ...(input.body === undefined ? {} : { body: input.body }),
      ...(sendAt === undefined ? {} : { sendAt }),
    });
    if (typeof result === 'string') refused(result);
    const { row, previousVersion } = result;
    await this.queue.discard(row.id, previousVersion);
    if (row.status === 'PENDING') {
      await this.queue.enqueueOrLeaveToSweep(row);
    }
    this.sender.notify(row);
    return toScheduledResponse(row);
  }

  /**
   * Sends it at once, through the same path as the worker, and answers with the message. A refusal
   * (no access any more, archived channel) leaves it failed with that error and answers with it.
   * Over the send limit (429) it is left as it was, its job included, and the 429 says when to
   * try again. If the send lost its claim meanwhile (UL-590), the answer is that of a claim refused
   * at the start: 409 while the message is still there, 404 once it is sent or deleted.
   */
  async sendNow(id: string, authorId: string, now = new Date()): Promise<MessageResponse> {
    const claimed = await this.repository.claimForSendNow(id, authorId, now);
    if (typeof claimed === 'string') refused(claimed);
    const { row, previous } = claimed;
    // The claim itself raised the version: the one before it tells whether the text was changed.
    const isUnchanged = previous.version === 1;
    let outcome;
    try {
      outcome = await this.sender.send(row, { enforceLateness: false, isUnchanged });
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 429) {
        // Other tabs may have read it as "sending" meanwhile: tell them it is back.
        if (await this.repository.unclaimSendNow(row, previous)) this.sender.notify(row);
        throw error;
      }
      // Not a refusal: leave it failed rather than SENDING forever, so the author can retry.
      await this.sender.giveUp(row, isUnchanged);
      await this.queue.discard(row.id, previous.version);
      throw error;
    }
    // Sent or failed for good: the job of the old version has nothing left to do.
    await this.queue.discard(row.id, previous.version);
    if (outcome.outcome === 'stale') refused(await this.repository.refusal(id, authorId));
    if (outcome.outcome === 'failed') {
      throw apiError(outcome.status, outcome.code as ErrorCode);
    }
    return outcome.message;
  }

  async delete(id: string, authorId: string): Promise<void> {
    const result = await this.repository.delete(id, authorId);
    if (typeof result === 'string') refused(result);
    await this.queue.discard(result.id, result.version);
    this.sender.notify(result);
  }

  /** In the future and at most a year ahead, by the server's clock. */
  private validSendAt(value: string, now: Date): Date {
    const sendAt = new Date(value);
    const ahead = sendAt.getTime() - now.getTime();
    if (!(ahead > 0) || ahead > MAX_AHEAD_MS) {
      throw apiError(400, 'scheduled_message.send_at_invalid');
    }
    return sendAt;
  }
}

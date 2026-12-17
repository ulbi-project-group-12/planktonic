import { HttpException, Injectable, Logger } from '@nestjs/common';
import {
  isErrorCode,
  type MessageResponse,
  SCHEDULED_MESSAGE_MAX_LATENESS_HOURS,
  SCHEDULED_MESSAGES_CHANGED_EVENT,
} from '@app/contracts';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { userRoom } from '../../core/realtime/rooms.js';
import { MessagesRepository } from '../messages/messages.repository.js';
import { MessagesService, toResponse } from '../messages/messages.service.js';
import {
  type ScheduledMessageRow,
  ScheduledMessagesRepository,
} from './scheduled-messages.repository.js';

const MAX_LATENESS_MS = SCHEDULED_MESSAGE_MAX_LATENESS_HOURS * 60 * 60 * 1000;

export type SendOutcome =
  | { outcome: 'sent'; message: MessageResponse }
  | { outcome: 'failed'; status: 403 | 404 | 409 | 410; code: string };

/**
 * Sends one claimed (SENDING) scheduled message through the regular send path (UL-201), for the
 * worker when it is due and for the api's "send now".
 *
 * Access is checked at send time, by `MessagesService.create` itself: what was allowed when the
 * author scheduled it may not be any more (they left the channel, it was archived). Scheduling
 * checks it too, but only to refuse early. A refusal is final: the row becomes FAILED with the
 * refusal's code and the author is told, never silence. Anything else (the database blinked) is
 * thrown, and the job retries.
 *
 * Duplicates: the send uses the scheduled message's `clientMsgId`, so a second run, whichever
 * layer let it through, gets the stored message back from `(authorId, clientMsgId)` and the
 * channel still has one message (UL-126).
 */
@Injectable()
export class ScheduledMessageSender {
  private readonly logger = new Logger(ScheduledMessageSender.name);

  constructor(
    private readonly messages: MessagesService,
    private readonly messagesRepository: MessagesRepository,
    private readonly repository: ScheduledMessagesRepository,
    private readonly realtime: RealtimePublisher,
  ) {}

  async send(
    row: ScheduledMessageRow,
    options: { now?: Date; enforceLateness: boolean },
  ): Promise<SendOutcome> {
    // Sent by an earlier run that died before marking it: done, whatever access says now. Only a
    // root message of this channel: the same key on a message elsewhere or on a thread reply
    // (UL-242) is not this one, and the send below then refuses it as a reused key.
    const earlier = await this.messagesRepository.findByKey(row.authorId, row.clientMsgId);
    if (earlier !== null && earlier.channelId === row.channelId && earlier.parentId === null) {
      await this.repository.markSent(row.id, earlier.id);
      this.notify(row);
      return { outcome: 'sent', message: toResponse(earlier) };
    }

    const now = options.now ?? new Date();
    if (options.enforceLateness && now.getTime() - row.sendAt.getTime() > MAX_LATENESS_MS) {
      return this.fail(row, 410, 'scheduled_message.expired');
    }

    try {
      const { message } = await this.messages.create(
        row.channelId,
        row.authorId,
        row.clientMsgId,
        row.body,
      );
      await this.repository.markSent(row.id, message.id);
      this.notify(row);
      return { outcome: 'sent', message };
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal === null) throw error;
      return this.fail(row, refusal.status, refusal.code);
    }
  }

  /**
   * Marks it failed after the last attempt of a transient error, so the author is not left waiting.
   * Unless the message was in fact sent and only marking it failed (`markSent` threw): then it is
   * marked sent. If even that lookup fails, it stays SENDING and the sweep takes it back later.
   */
  async giveUp(row: {
    id: string;
    authorId: string;
    channelId: string;
    clientMsgId: string;
  }): Promise<void> {
    const sent = await this.messagesRepository.findByKey(row.authorId, row.clientMsgId);
    if (sent !== null && sent.channelId === row.channelId && sent.parentId === null) {
      await this.repository.markSent(row.id, sent.id);
    } else {
      await this.repository.markFailed(row.id, 'server.internal');
    }
    this.notify(row);
  }

  /** Tells the author's sockets to refetch their scheduled list (`user:{id}`, after the commit). */
  notify(row: { authorId: string; channelId: string }): void {
    this.realtime.publish(userRoom(row.authorId), SCHEDULED_MESSAGES_CHANGED_EVENT, {
      channelId: row.channelId,
    });
  }

  private async fail(
    row: ScheduledMessageRow,
    status: 403 | 404 | 409 | 410,
    code: string,
  ): Promise<SendOutcome> {
    this.logger.log(`Scheduled message ${row.id} not sent: ${code}`);
    await this.repository.markFailed(row.id, code);
    this.notify(row);
    return { outcome: 'failed', status, code };
  }
}

/** A refusal of the send path (no access, archived, key reused): final, not worth a retry. */
function refusalOf(error: unknown): { status: 403 | 404 | 409; code: string } | null {
  if (!(error instanceof HttpException)) return null;
  const status = error.getStatus();
  if (status !== 403 && status !== 404 && status !== 409) return null;
  const body = error.getResponse();
  const code =
    typeof body === 'object' && 'code' in body && isErrorCode(body.code)
      ? body.code
      : status === 403
        ? 'message.send_forbidden'
        : status === 404
          ? 'channel.not_found'
          : 'message.client_msg_id_reused';
  return { status, code };
}

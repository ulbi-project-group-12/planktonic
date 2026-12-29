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
import { SCHEDULE_ALREADY_SENT, wasSentWith } from '../messages/scheduled-key.js';
import {
  type ScheduledMessageRow,
  ScheduledMessagesRepository,
  SendSupersededError,
} from './scheduled-messages.repository.js';

const MAX_LATENESS_MS = SCHEDULED_MESSAGE_MAX_LATENESS_HOURS * 60 * 60 * 1000;

export type SendOutcome =
  | { outcome: 'sent'; message: MessageResponse }
  | { outcome: 'failed'; status: 403 | 404 | 409 | 410; code: string }
  /** Another sender or an edit took the message over: this send published and changed nothing. */
  | { outcome: 'stale' };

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
 *
 * An ordinary message may have taken that key with another text (UL-1051). The insert of either one
 * settles the scheduled message, so the comparison here is for one stored before that rule, or claimed
 * just before that insert: it fails with `scheduled_message.already_sent` and keeps its text.
 *
 * Late senders (UL-590): the row is marked sent in the transaction that inserts the message, and only
 * while it is still the claimed version. A sender that froze past the sweep's release therefore
 * publishes nothing, whatever the author did meanwhile, and marks nothing: the outcome is `stale`.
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

  /**
   * `isUnchanged`: nobody has changed the text since it was scheduled. By default the first version
   * tells; a caller whose own claim raised the version says it itself.
   */
  async send(
    row: ScheduledMessageRow,
    options: { now?: Date; enforceLateness: boolean; isUnchanged?: boolean },
  ): Promise<SendOutcome> {
    const { isUnchanged = row.version === 1 } = options;
    // Sent by an earlier run that died before marking it: done, whatever access says now. Only a
    // root message of this channel: the same key on a message elsewhere or on a thread reply
    // (UL-242) is not this one, and the send below then refuses it as a reused key.
    const earlier = await this.messagesRepository.findByKey(row.authorId, row.clientMsgId);
    if (earlier !== null && earlier.channelId === row.channelId && earlier.parentId === null) {
      return this.sentAlready(row, toResponse(earlier), isUnchanged);
    }

    const now = options.now ?? new Date();
    if (options.enforceLateness && now.getTime() - row.sendAt.getTime() > MAX_LATENESS_MS) {
      return this.fail(row, 410, 'scheduled_message.expired');
    }

    try {
      const { message, created } = await this.messages.create(
        row.channelId,
        row.authorId,
        row.clientMsgId,
        row.body,
        undefined,
        [],
        (tx) => this.repository.markSentIn(tx, row),
      );
      // A concurrent run stored it first: nothing was inserted here, so nothing was marked either.
      if (!created) return await this.sentAlready(row, message, isUnchanged);
      this.notify(row);
      return { outcome: 'sent', message };
    } catch (error) {
      if (error instanceof SendSupersededError) return this.stale(row);
      const refusal = refusalOf(error);
      if (refusal === null) throw error;
      return this.fail(row, refusal.status, refusal.code);
    }
  }

  /**
   * Marks it failed after the last attempt of a transient error, so the author is not left waiting.
   * Unless the message was in fact sent and only marking it failed (`markSent` threw): then it is
   * marked sent, or failed as `send` would if the channel has another text. If even that lookup fails,
   * it stays SENDING and the sweep takes it back later.
   * A message another sender owns by now is left alone, and nobody is told. If this version was sent
   * (its commit went through, then something threw), the author is told though no row changes here:
   * nobody has heard of it yet (UL-590). `isUnchanged` is as in `send`.
   */
  async giveUp(
    row: {
      id: string;
      version: number;
      authorId: string;
      channelId: string;
      clientMsgId: string;
      body: string;
    },
    isUnchanged = row.version === 1,
  ): Promise<void> {
    const sent = await this.messagesRepository.findByKey(row.authorId, row.clientMsgId);
    let marked: boolean;
    if (sent?.channelId !== row.channelId || sent.parentId !== null) {
      marked = await this.repository.markFailed(row.id, row.version, 'server.internal');
    } else if (hasTextOf(row, toResponse(sent), isUnchanged)) {
      marked = await this.repository.markSent(row.id, row.version, sent.id);
    } else {
      marked = await this.repository.markFailed(row.id, row.version, SCHEDULE_ALREADY_SENT);
    }
    if (marked || (await this.repository.findSent(row.id, row.version)) !== null) this.notify(row);
  }

  /** Tells the author's sockets to refetch their scheduled list (`user:{id}`, after the commit). */
  notify(row: { authorId: string; channelId: string }): void {
    this.realtime.publish(userRoom(row.authorId), SCHEDULED_MESSAGES_CHANGED_EVENT, {
      channelId: row.channelId,
    });
  }

  /**
   * The channel already has the message of this `clientMsgId`. That alone does not make it this
   * send: it is, if the claimed version is marked sent now or was by another run of the same claim.
   * Otherwise a later version sent it, and this sender lost its claim (UL-590), or it is an ordinary
   * message with another text (UL-1051).
   */
  private async sentAlready(
    row: ScheduledMessageRow,
    message: MessageResponse,
    isUnchanged: boolean,
  ): Promise<SendOutcome> {
    const isItsText = hasTextOf(row, message, isUnchanged);
    if (!isItsText || !(await this.repository.markSent(row.id, row.version, message.id))) {
      const sent = await this.repository.findSent(row.id, row.version);
      if (sent?.messageId !== message.id) {
        return isItsText ? this.stale(row) : this.fail(row, 409, SCHEDULE_ALREADY_SENT);
      }
    }
    this.notify(row);
    return { outcome: 'sent', message };
  }

  private async fail(
    row: ScheduledMessageRow,
    status: 403 | 404 | 409 | 410,
    code: string,
  ): Promise<SendOutcome> {
    if (!(await this.repository.markFailed(row.id, row.version, code))) {
      // The insert of the message that took the key has failed this very version, and told the author.
      const isFailed = await this.repository.isFailed(row.id, row.version, code);
      return isFailed ? { outcome: 'failed', status, code } : this.stale(row);
    }
    this.logger.log(`Scheduled message ${row.id} not sent: ${code}`);
    this.notify(row);
    return { outcome: 'failed', status, code };
  }

  /** Final for this sender: the message is not its own any more, so nobody is told anything. */
  private stale(row: ScheduledMessageRow): SendOutcome {
    this.logger.log(
      `Scheduled message ${row.id} not sent: version ${String(row.version)} was superseded`,
    );
    return { outcome: 'stale' };
  }
}

/** Whether `message`, stored under the key of the scheduled `row`, was sent with the row's text. */
function hasTextOf(row: { body: string }, message: MessageResponse, isUnchanged: boolean): boolean {
  return wasSentWith(
    { body: row.body, isUnchanged },
    { ...message, isForward: message.forwarded !== undefined },
  );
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

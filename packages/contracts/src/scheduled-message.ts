import { z } from 'zod';
import { ErrorCode } from './errors.js';
import { ClientMsgId, MESSAGE_BODY_MAX_LENGTH } from './message.js';

/**
 * Scheduled messages (UL-201): the author writes a message now and the server sends it at
 * `sendAt` through the regular send path, with the scheduled message's `clientMsgId`, so the
 * channel gets one ordinary message however many times the send runs.
 *
 * Times are UTC instants on the wire. The client turns the author's local choice ("tomorrow at
 * 9:00" in the browser's time zone) into the instant, the server never guesses a zone.
 */

/** How far ahead a message may be scheduled. */
export const SCHEDULED_MESSAGE_MAX_DAYS_AHEAD = 365;
/**
 * The most pending scheduled messages one person has, in all channels (UL-920); over it, a new one is
 * `409 scheduled_message.limit_reached`.
 */
export const SCHEDULED_MESSAGES_PENDING_MAX = 100;

/**
 * How late a send may still go out. A worker that was down longer than this does not post a
 * day-old message as if it were fresh: the scheduled message fails with
 * `scheduled_message.expired` and the author decides.
 */
export const SCHEDULED_MESSAGE_MAX_LATENESS_HOURS = 24;

/**
 * `pending`: waits for `sendAt`. `sending`: being sent right now (no edit or delete).
 * `failed`: could not be sent, `failureCode` says why; the author may move it or delete it.
 * `sent`: already sent. A sent message leaves the list (it is an ordinary message of the channel from
 * then on); only a retried create finds one, and is told so rather than that it still waits.
 */
export const ScheduledMessageStatus = z.enum(['pending', 'sending', 'failed', 'sent']);

export type ScheduledMessageStatus = z.infer<typeof ScheduledMessageStatus>;

const SendAt = z.iso.datetime({ offset: true });

/** Path params of `POST /channels/:channelId/scheduled-messages`. */
export const ChannelScheduledMessagesParams = z.object({ channelId: z.uuid() });

export type ChannelScheduledMessagesParams = z.infer<typeof ChannelScheduledMessagesParams>;

/** Path params of `/scheduled-messages/:scheduledMessageId[...]`. */
export const ScheduledMessageParams = z.object({ scheduledMessageId: z.uuid() });

export type ScheduledMessageParams = z.infer<typeof ScheduledMessageParams>;

/**
 * Body of `POST` a scheduled message. `clientMsgId` makes scheduling idempotent (a retry returns
 * the stored one) and becomes the key of the message the send creates. `sendAt` must be in the
 * future and at most `SCHEDULED_MESSAGE_MAX_DAYS_AHEAD` days ahead (checked by the server, which
 * owns the clock: `400 scheduled_message.send_at_invalid`). No attachments or slash commands yet.
 */
export const CreateScheduledMessageBody = z.object({
  clientMsgId: ClientMsgId,
  body: z.string().min(1).max(MESSAGE_BODY_MAX_LENGTH),
  sendAt: SendAt,
});

export type CreateScheduledMessageBody = z.infer<typeof CreateScheduledMessageBody>;

/**
 * Body of `PATCH` a scheduled message: a new text, a new time, or both. Moving a failed one puts it
 * back in the queue. At least one field.
 */
export const UpdateScheduledMessageBody = z
  .object({
    body: z.string().min(1).max(MESSAGE_BODY_MAX_LENGTH).optional(),
    sendAt: SendAt.optional(),
  })
  .refine((value) => value.body !== undefined || value.sendAt !== undefined, {
    message: 'body or sendAt is required',
  });

export type UpdateScheduledMessageBody = z.infer<typeof UpdateScheduledMessageBody>;

/** Query of `GET /scheduled-messages`: the caller's own, optionally of one channel. */
export const GetScheduledMessagesQuery = z.object({ channelId: z.uuid().optional() });

export type GetScheduledMessagesQuery = z.infer<typeof GetScheduledMessagesQuery>;

/** A scheduled message as its author sees it. Nobody else ever does. */
export const ScheduledMessageResponse = z.object({
  id: z.uuid(),
  channelId: z.uuid(),
  clientMsgId: z.uuid(),
  body: z.string(),
  /** ISO 8601 UTC instant the message is (or was) due. */
  sendAt: z.iso.datetime(),
  status: ScheduledMessageStatus,
  /** Why the send failed (`message.send_forbidden`, `channel.not_found`, ...); null unless failed. */
  failureCode: ErrorCode.nullable(),
  createdAt: z.iso.datetime(),
});

export type ScheduledMessageResponse = z.infer<typeof ScheduledMessageResponse>;

/** `GET /scheduled-messages`: soonest first. */
export const GetScheduledMessagesResponse = z.object({
  scheduledMessages: z.array(ScheduledMessageResponse),
});

export type GetScheduledMessagesResponse = z.infer<typeof GetScheduledMessagesResponse>;

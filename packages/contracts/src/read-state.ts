import { z } from 'zod';
import { MessageSeq } from './message.js';

/**
 * How far the caller has read a channel (UL-229): a decimal string like `MessageSeq`, but `"0"`
 * is allowed — nothing read yet.
 */
export const ReadSeq = z.string().regex(/^(0|[1-9][0-9]*)$/);

export type ReadSeq = z.infer<typeof ReadSeq>;

/**
 * The caller's unread state of one channel, sent with every channel, DM and group list entry
 * (UL-229). `unreadCount` is `lastSeq − lastReadSeq` on the server, never a count of rows, and
 * never negative. Messages the caller sent themselves are never unread: a send moves the sender's
 * own pointer.
 */
export const ChannelUnreadSchema = z.object({
  lastReadSeq: ReadSeq,
  unreadCount: z.number().int().min(0),
  /**
   * The caller's unread mentions in the channel (UL-236): `mentions` rows of the caller with a
   * `seq` above `lastReadSeq`. A part of `unreadCount`, never more than it.
   */
  mentionCount: z.number().int().min(0),
});

export type ChannelUnread = z.infer<typeof ChannelUnreadSchema>;

/** Path params of `POST /channels/:channelId/read`. */
export const MarkChannelReadParams = z.object({ channelId: z.uuid() });

export type MarkChannelReadParams = z.infer<typeof MarkChannelReadParams>;

/**
 * Body of `POST /channels/:channelId/read`: the caller has read the channel up to `seq`.
 * Monotonic: a smaller `seq` than the stored one changes nothing, so two requests with 50 and 40
 * leave 50 in any order. A `seq` past the channel's last message is clamped to it.
 */
export const MarkChannelReadRequestSchema = z.object({ seq: MessageSeq });

export type MarkChannelReadRequest = z.infer<typeof MarkChannelReadRequestSchema>;

/** The stored state after the mark: may be ahead of the request if another tab read further. */
export const MarkChannelReadResponseSchema = ChannelUnreadSchema.extend({ channelId: z.uuid() });

export type MarkChannelReadResponse = z.infer<typeof MarkChannelReadResponseSchema>;

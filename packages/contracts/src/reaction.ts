import { z } from 'zod';

/**
 * One emoji as Unicode defines it (an RGI emoji: a single code point, a skin-tone or ZWJ sequence,
 * a flag). A skin tone is part of the string, so 👍 and 👍🏽 are two different reactions, as in
 * Slack (UL-246). Not a shortcode: the client renders the string as it is.
 */
const RGI_EMOJI = /^\p{RGI_Emoji}$/v;

/** Longest emoji string accepted, in UTF-16 units: the longest ZWJ family sequences fit with room. */
export const REACTION_EMOJI_MAX_LENGTH = 32;

/** A reaction emoji on the wire (`:emoji` path param, summary item). */
export const ReactionEmoji = z
  .string()
  .max(REACTION_EMOJI_MAX_LENGTH)
  .regex(RGI_EMOJI, 'emoji must be a single emoji');

export type ReactionEmoji = z.infer<typeof ReactionEmoji>;

/**
 * One chip under a message: the emoji, how many people put it and whether the reader is one of
 * them. The summary is per reader, so `mine` differs between two readers of the same page.
 */
export const MessageReactionSchema = z.object({
  emoji: ReactionEmoji,
  count: z.number().int().min(1),
  mine: z.boolean(),
});

export type MessageReaction = z.infer<typeof MessageReactionSchema>;

/**
 * Path params of `PUT`/`DELETE /channels/:channelId/messages/:messageId/reactions/:emoji`. The
 * emoji is percent-encoded in the URL; the framework decodes it before validation.
 */
export const MessageReactionParams = z.object({
  channelId: z.uuid(),
  messageId: z.uuid(),
  emoji: ReactionEmoji,
});

export type MessageReactionParams = z.infer<typeof MessageReactionParams>;

/**
 * Answer of both reaction routes: the message's summary after the change, in the order the chips
 * are shown (by the first time each emoji was put). Idempotent: a repeated `PUT` or `DELETE`
 * changes nothing and answers `200` with the same summary.
 */
export const MessageReactionsResponse = z.object({
  messageId: z.uuid(),
  reactions: z.array(MessageReactionSchema),
});

export type MessageReactionsResponse = z.infer<typeof MessageReactionsResponse>;

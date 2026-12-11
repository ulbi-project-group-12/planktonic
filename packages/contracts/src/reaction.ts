import { z } from 'zod';

/**
 * One emoji as Unicode defines it (an RGI emoji: a single code point, a skin-tone or ZWJ sequence,
 * a flag). A skin tone is part of the string, so 👍 and 👍🏽 are two different reactions, as in
 * Slack (UL-246). Not a shortcode: the client renders the string as it is.
 */
let rgiEmoji: RegExp | null | undefined;

/**
 * Built on first use, not as a literal: a `/v` literal in a shared module is a parse error on an
 * engine without the flag (Safari < 17, Chrome < 112), which would break the whole bundle that
 * imports the contracts. There the check falls back to "no letters, digits or spaces" and the
 * server, which always has `v`, stays the authority. Kept out of the schema as a `pattern` too:
 * `\p{RGI_Emoji}` is not valid in the `u` mode JSON Schema consumers compile patterns with.
 */
function isSingleEmoji(value: string): boolean {
  if (rgiEmoji === undefined) {
    try {
      rgiEmoji = new RegExp('^\\p{RGI_Emoji}$', 'v');
    } catch {
      rgiEmoji = null;
    }
  }
  return rgiEmoji === null ? looksLikeEmoji(value) : rgiEmoji.test(value);
}

/**
 * The check without the `v` flag: a keycap (`1️⃣`, `#️⃣`) is an emoji built on a digit or a symbol,
 * so it is let through before the ban on letters, digits and spaces. Exported for its tests only.
 */
export function looksLikeEmoji(value: string): boolean {
  if (/^[0-9#*]\uFE0F\u20E3$/u.test(value)) return true;
  return !/[\p{L}\p{N}\s]/u.test(value);
}

/** Longest emoji string accepted, in UTF-16 units: the longest ZWJ family sequences fit with room. */
export const REACTION_EMOJI_MAX_LENGTH = 32;

/** A reaction emoji on the wire (`:emoji` path param, summary item). */
export const ReactionEmoji = z
  .string()
  .min(1)
  .max(REACTION_EMOJI_MAX_LENGTH)
  .refine(isSingleEmoji, 'emoji must be a single emoji')
  .meta({ description: 'Exactly one emoji (RGI), skin tone included', example: '👍' });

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

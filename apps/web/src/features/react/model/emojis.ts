/**
 * The reactions the picker offers (UL-246): a fixed set, no picker library (a new dependency needs
 * the catalog and the FE sub-lead's agreement first). The API accepts any single emoji, skin tones
 * included, so a full picker can replace this list later without a contract change.
 */
export const REACTION_EMOJIS = [
  '👍',
  '👎',
  '❤️',
  '😂',
  '🎉',
  '🙏',
  '👀',
  '🔥',
  '🚀',
  '✅',
  '❌',
  '🤔',
  '😮',
  '😢',
  '👏',
  '💯',
] as const;

/** What the bot says, in one language; `product` is the display name. */
export interface BotRepliesCopy {
  /** `/start` without a link token. */
  greeting: string;
  /** `/start <token>` that linked this chat. */
  linked: string;
  /** `/start <token>` with an unknown, used or expired token: one text for all, no oracle. */
  linkInvalid: string;
  /** `/stop`, the settings' Unlink button or nothing to unlink: the chat gets no more messages. */
  unlinked: string;
}

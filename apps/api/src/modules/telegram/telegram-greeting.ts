// The bot's replies (UL-353, UL-354). The texts live in the `messages/<locale>/` dictionaries
// (docs/i18n.md "Guards"); a link token is never part of a reply.
import type { BotRepliesCopy } from './messages/bot-replies.copy.js';
import { botRepliesEn } from './messages/en/bot-replies.js';
import { botRepliesRu } from './messages/ru/bot-replies.js';

/** The replies in the user's Telegram language: Russian for `ru*`, English otherwise. */
export function botReplies(product: string, languageCode: string | undefined): BotRepliesCopy {
  return languageCode?.toLowerCase().startsWith('ru')
    ? botRepliesRu(product)
    : botRepliesEn(product);
}

/** The reply to a plain `/start`. */
export function startGreeting(product: string, languageCode: string | undefined): string {
  return botReplies(product, languageCode).greeting;
}

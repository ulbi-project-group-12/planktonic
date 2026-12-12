import type { BotRepliesCopy } from '../bot-replies.copy.js';

/** The bot's replies in English; `product` is the display name. */
export const botRepliesEn = (product: string): BotRepliesCopy => ({
  greeting:
    `Hi! This is the ${product} bot. Mentions, assigned tasks, review requests and standup ` +
    'reminders will arrive here. Link Telegram in your notification settings.',
  linked: (account) =>
    `Done: Telegram is linked to the ${product} account ${account}. Notifications will arrive here.`,
  chatTaken:
    `This Telegram is already linked to another ${product} account. ` +
    'Unlink it in that account’s notification settings first, then open the link again.',
  alreadyLinked: `This Telegram is already linked to a ${product} account.`,
  linkInvalid:
    'This link has expired or was already used. Open your notification settings ' +
    `in ${product} and get a new one.`,
  unlinked:
    `Telegram is unlinked from ${product}: no more notifications will arrive here. ` +
    'You can link it again in your notification settings.',
});

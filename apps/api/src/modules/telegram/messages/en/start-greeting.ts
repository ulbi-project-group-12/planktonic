/** The reply to `/start` in English; `product` is the display name. */
export const startGreetingEn = (product: string): string =>
  `Hi! This is the ${product} bot. Mentions, assigned tasks, review requests and standup ` +
  'reminders will arrive here. You will be able to link Telegram in your profile settings.';

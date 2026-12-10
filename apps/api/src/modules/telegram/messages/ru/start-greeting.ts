/** The reply to `/start` in Russian; `product` is the display name. */
export const startGreetingRu = (product: string): string =>
  `Привет! Это бот ${product}. Сюда будут приходить уведомления: упоминания, назначенные ` +
  'задачи, запросы ревью и напоминания о стендапе. Привязать Telegram можно будет в ' +
  'настройках профиля.';

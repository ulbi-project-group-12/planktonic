import type { TestNotificationCopy } from '../test-notification.copy.js';

export const testNotificationRu = (product: string): TestNotificationCopy => ({
  title: `${product}: тестовое уведомление`,
  body: 'Push-уведомления на этом устройстве работают.',
});

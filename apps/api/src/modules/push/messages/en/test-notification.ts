import type { TestNotificationCopy } from '../test-notification.copy.js';

export const testNotificationEn = (product: string): TestNotificationCopy => ({
  title: `${product}: test notification`,
  body: 'Push notifications work on this device.',
});

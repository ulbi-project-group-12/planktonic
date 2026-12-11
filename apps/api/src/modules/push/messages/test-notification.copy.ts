import type { Locale } from '@app/contracts';
import { testNotificationEn } from './en/test-notification.js';
import { testNotificationRu } from './ru/test-notification.js';

/** The test notification's text (UL-361); `product` is the display name. */
export interface TestNotificationCopy {
  title: string;
  body: string;
}

const COPY: Record<Locale, (product: string) => TestNotificationCopy> = {
  en: testNotificationEn,
  ru: testNotificationRu,
};

export function testNotificationCopy(locale: Locale, product: string): TestNotificationCopy {
  return COPY[locale](product);
}

import type { Page } from '@playwright/test';
import type { Locale, Translate } from './messages.js';
import { expect } from './test.js';
import { bodyOf, type UnreadChannel } from './unread-channel.js';

/** The low phone screens of UL-853, the browser's bars shown. */
export const LOW_SCREENS = [
  { width: 375, height: 553 },
  { width: 360, height: 560 },
];

/** Enough messages for the feed to open at its end with unread ones above it. */
export const MESSAGES = 30;

/**
 * With the unread bar shown, the channel still has two messages and the whole Send button on the
 * screen, and nothing is wider than the screen. jsdom has no layout: only a browser can tell.
 */
export async function expectRoomForTheFeed(
  page: Page,
  channel: UnreadChannel,
  t: Translate,
  locale: Locale = 'en',
): Promise<void> {
  await page.goto(channel.path);
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
  const bar = page.getByRole('region', { name: t('chat.feed.unreadAbove.region') });
  await expect(bar).toBeVisible();
  const feed = page.getByRole('log', { name: t('chat.feed.label') });
  for (const seq of [MESSAGES - 1, MESSAGES]) {
    await expect(feed.getByText(bodyOf(seq), { exact: true })).toBeInViewport({ ratio: 1 });
  }
  await expect(
    page.getByRole('button', { name: t('chat.composer.send'), exact: true }),
  ).toBeInViewport({ ratio: 1 });

  const height = async (locator: typeof feed) => {
    const box = await locator.boundingBox();
    if (!box) throw new Error('the element is not shown');
    return box.height;
  };
  expect(await height(feed)).toBeGreaterThanOrEqual(130);
  expect(await height(bar)).toBeLessThanOrEqual(52);
  // One row of buttons, also with a name on two lines: a wrap must not move the buttons.
  const header = page.locator('main header');
  expect(await height(header)).toBeLessThanOrEqual(45);
  await page.evaluate(
    "document.querySelector('main header h1').textContent = 'long-name-'.repeat(20)",
  );
  expect(await height(header)).toBeLessThanOrEqual(45);
  // A string: this package compiles without the DOM types.
  expect(
    await page.evaluate<number>(
      "Math.max(...[document.documentElement, document.querySelector('[data-slot=app-content]')].map((el) => el.scrollWidth - el.clientWidth))",
    ),
  ).toBeLessThanOrEqual(0);
}

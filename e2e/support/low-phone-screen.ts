import type { Locator, Page } from '@playwright/test';
import type { Locale, Translate } from './messages.js';
import { expect } from './test.js';
import { bodyOf, settledGap, type UnreadChannel } from './unread-channel.js';

/** The low phone screens of UL-853, the browser's bars shown. */
export const LOW_SCREENS = [
  { width: 375, height: 553 },
  { width: 360, height: 560 },
];

/** Enough messages for the feed to open at its end with unread ones above it. */
export const MESSAGES = 30;

async function height(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('the element is not shown');
  return box.height;
}

/**
 * UL-855 in landscape: the composer is one row, the same size with and without the focus, its
 * field has the 16 px text that keeps iOS from zooming, and one whole message is on the screen
 * under the unread bar.
 */
export async function expectOneRowComposer(
  page: Page,
  channel: UnreadChannel,
  t: Translate,
): Promise<void> {
  await page.goto(channel.path);
  await expect(page.getByRole('region', { name: t('chat.feed.unreadAbove.region') })).toBeVisible();
  const feed = page.getByRole('log', { name: t('chat.feed.label') });
  await expect(feed.locator(`[data-message-seq="${String(MESSAGES)}"]`)).toBeInViewport({
    ratio: 1,
  });
  const composer = page.getByRole('form', { name: t('chat.composer.form') });
  const field = composer.getByRole('combobox', { name: t('chat.composer.label'), exact: true });
  const send = composer.getByRole('button', { name: t('chat.composer.send'), exact: true });
  await expect(send).toBeInViewport({ ratio: 1 });
  await expect(field).toHaveCSS('font-size', '16px');
  const before = await composer.boundingBox();
  expect(before?.height).toBeLessThanOrEqual(60);
  await field.tap();
  await expect(field).toBeFocused();
  expect(await composer.boundingBox()).toEqual(before);
  // One row: the field and the buttons on both sides of it share their middle line.
  const middle = async (locator: Locator) => {
    const box = await locator.boundingBox();
    if (!box) throw new Error('the element is not shown');
    return box.y + box.height / 2;
  };
  const attach = composer.getByRole('button', { name: t('chat.composer.attach'), exact: true });
  for (const button of [attach, send]) {
    expect(Math.abs((await middle(button)) - (await middle(field)))).toBeLessThanOrEqual(6);
  }
}

/**
 * A phone turned there and back with a long unsent draft (UL-855): the field takes another height
 * each time, and a reader at the end of the feed stays there and sees the next message.
 */
export async function expectEndKeptWhenTurned(
  page: Page,
  channel: UnreadChannel,
  t: Translate,
): Promise<void> {
  const upright = page.viewportSize();
  if (!upright) throw new Error('the page has no fixed size');
  await page.goto(channel.path);
  const feed = page.getByRole('log', { name: t('chat.feed.label') });
  await expect(feed.getByText(bodyOf(MESSAGES), { exact: true })).toBeInViewport({ ratio: 1 });
  const field = page.getByRole('combobox', { name: t('chat.composer.label'), exact: true });
  await field.fill(Array.from({ length: 45 }, (_, word) => `word${String(word)}`).join(' '));
  expect(await settledGap(feed)).toBeLessThanOrEqual(1);
  const before = await height(field);

  await page.setViewportSize({ width: upright.height, height: upright.width });
  expect(await settledGap(feed)).toBeLessThanOrEqual(1);
  expect(await height(field)).toBeLessThan(before);
  await page.setViewportSize(upright);
  expect(await settledGap(feed)).toBeLessThanOrEqual(1);
  // The whole draft is shown again, as before the turn.
  expect(await height(field)).toBe(before);

  await channel.fillTo(MESSAGES + 1);
  await expect(feed.getByText(bodyOf(MESSAGES + 1), { exact: true })).toBeInViewport({ ratio: 1 });
}

/**
 * Several files with a long name (UL-855): each keeps its Remove button inside the composer, the
 * list scrolls instead of growing, and Send stays on the screen. The last one is refused: its row
 * is below the fold, but its name and the reason are in view.
 */
export async function expectAttachmentsInside(page: Page, t: Translate): Promise<void> {
  const composer = page.getByRole('form', { name: t('chat.composer.form') });
  const longName = (file: number) =>
    `Screenshot_20261222-150937_com.android.chrome.beta_original_${String(file)}.screenshot.txt`;
  const names = [1, 2, 3, 4].map(longName);
  await composer.getByTestId('composer-file-input').setInputFiles(
    names.map((name, index) => ({
      name,
      mimeType: index === names.length - 1 ? 'application/x-msdownload' : 'text/plain',
      buffer: Buffer.from('text'),
    })),
  );
  // Before anything scrolls the list. The ratio also counts what the composer's boxes clip.
  const failed = composer.getByTestId('failed-files');
  for (const text of [
    t('chat.composer.filesFailed', { failed: '1', total: '4', names: longName(4) }),
    t('errors.api.file.type_not_allowed'),
  ]) {
    // Not 1: the clipped box of an inline text is rounded.
    await expect(failed.getByText(text, { exact: true })).toBeInViewport({ ratio: 0.95 });
  }
  // Geometry, not visibility: scrolling to a button would also scroll the clipped box sideways
  // and hide that the list is wider than the composer.
  const box = await composer.boundingBox();
  if (!box) throw new Error('the composer is not shown');
  for (const name of names) {
    const remove = composer.getByRole('button', {
      name: t('chat.composer.removeFile', { name }),
      exact: true,
    });
    await expect
      .poll(async () => {
        const button = await remove.boundingBox();
        return button === null ? Infinity : button.x + button.width - (box.x + box.width);
      })
      .toBeLessThanOrEqual(0);
  }
  await expect(
    composer.getByRole('button', { name: t('chat.composer.send'), exact: true }),
  ).toBeInViewport({ ratio: 1 });
}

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

  expect(await height(feed)).toBeGreaterThanOrEqual(130);
  expect(await height(bar)).toBeLessThanOrEqual(52);
  // UL-855: the compact composer.
  const composer = page.getByRole('form', { name: t('chat.composer.form') });
  expect(await height(composer)).toBeLessThanOrEqual(100);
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

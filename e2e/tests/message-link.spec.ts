import type { Page } from '@playwright/test';
import { t } from '../support/messages.js';
import { expect, test } from '../support/test.js';
import { bodyOf, createChannel, disposeUnreadChannels } from '../support/unread-channel.js';

/**
 * UL-859: a `?message=<id>` link opened by a page load shows that message. The list scrolls to the
 * place it opens at some frames after it was mounted, by the heights of its rows: only a browser
 * has both, the unit tests mock the list.
 */

test.afterEach(disposeUnreadChannels);

function message(page: Page, seq: number) {
  return page
    .getByRole('log', { name: t('chat.feed.label') })
    .getByText(bodyOf(seq), { exact: true });
}

for (const { name, total, target } of [
  { name: 'a channel that opens at its end', total: 40, target: 15 },
  // More unread than one page of the feed holds: without the link it opens at the first of them.
  { name: 'a channel that opens at its first unread message', total: 80, target: 55 },
]) {
  test(`a link to a message opens ${name} on that message, also after a reload`, async ({
    page,
    baseURL,
  }) => {
    const channel = await createChannel(baseURL!);
    await channel.fillTo(total);

    await page.goto(channel.linkTo(target));
    await expect(message(page, target)).toBeInViewport({ ratio: 1 });
    // What was skipped stays unread.
    await expect(
      page.getByRole('region', { name: t('chat.feed.unreadAbove.region') }),
    ).toBeVisible();

    // The reader is not at the end: a new message waits below and does not take them there.
    await channel.fillTo(total + 1);
    await expect(page.getByRole('button', { name: /^1 new message/ })).toBeVisible();
    await expect(message(page, target)).toBeInViewport({ ratio: 1 });

    await page.reload();
    await expect(message(page, target)).toBeInViewport({ ratio: 1 });
    await expect(message(page, total + 1)).not.toBeInViewport();
  });
}

/**
 * UL-861: the message is far older than the pages the feed has loaded. The seq in the page is not in
 * the link: the api finds the message by its id.
 */
test('a link to a very old message opens the channel around it, highlighted', async ({
  page,
  baseURL,
}) => {
  const channel = await createChannel(baseURL!);
  await channel.fillTo(120);

  await page.goto(channel.linkTo(3));
  // First, because the highlight fades after two seconds.
  await expect(page.locator('[data-highlighted]')).toContainText(bodyOf(3));
  await expect(message(page, 3)).toBeInViewport({ ratio: 1 });
  // The newest messages are not on the way there.
  await expect(message(page, 120)).toHaveCount(0);

  await page.getByRole('button', { name: t('chat.feed.backToLatest') }).click();
  await expect(message(page, 120)).toBeInViewport({ ratio: 1 });
});

test('a link to a message of another channel says that it was not found', async ({
  page,
  baseURL,
}) => {
  const channel = await createChannel(baseURL!);
  const other = await createChannel(baseURL!);
  await channel.fillTo(2);
  await other.fillTo(1);
  const foreignId = new URL(other.linkTo(1), baseURL).searchParams.get('message')!;

  await page.goto(`${channel.path}?message=${foreignId}`);
  await expect(page.getByRole('status', { name: t('chat.feed.feedStatus') })).toHaveText(
    t('chat.feed.linkNotFound'),
  );
  await expect(message(page, 2)).toBeInViewport({ ratio: 1 });

  await page.getByRole('button', { name: t('chat.feed.linkNotFoundDismiss') }).click();
  await expect(page.getByText(t('chat.feed.linkNotFound'))).toHaveCount(0);
});

/**
 * UL-865: pins far apart. The old one is chosen at the end of the feed, which has not loaded it; the
 * new one in the window around the old message. The closing panel must not keep the focus.
 */
test('a pin leads to its message, also an old one and from there back to a new one', async ({
  page,
  baseURL,
}) => {
  const channel = await createChannel(baseURL!);
  await channel.fillTo(120);
  await channel.pin(3);
  await channel.pin(100);

  await page.goto(channel.path);
  // The channel opens at its first unread message, near the old pin.
  await page.getByRole('button', { name: t('chat.feed.backToLatest') }).click();
  await expect(message(page, 120)).toBeInViewport({ ratio: 1 });
  await expect(message(page, 3)).toHaveCount(0);

  const oldId = new URL(channel.linkTo(3), baseURL).searchParams.get('message');
  const lookup = page.waitForRequest(
    (request) => new URL(request.url()).searchParams.get('aroundMessageId') === oldId,
  );
  for (const target of [3, 100]) {
    await page.getByRole('button', { name: t('chat.pins.openWithCount', { count: '2' }) }).click();
    await page
      .getByRole('dialog', { name: t('chat.pins.title') })
      .getByText(bodyOf(target), { exact: true })
      .click();
    await expect(page.locator('[data-highlighted]')).toContainText(bodyOf(target));
    await expect(message(page, target)).toBeInViewport({ ratio: 1 });
    await expect(page.locator(`[data-message-seq="${String(target)}"]`)).toBeFocused();
  }
  await lookup;
});

/**
 * UL-1080: the address does not change at the second press, so only the router's own signal tells of
 * it, which unit tests can but imitate. One original is among the loaded messages, the other is not.
 */
test('a link in the feed leads to its message again after the reader has scrolled away', async ({
  page,
  baseURL,
}) => {
  const channel = await createChannel(baseURL!);
  await channel.fillTo(70);
  await channel.forward(40);
  await channel.forward(3);

  await page.goto(channel.path);
  // By the number: a copy has the text of its original.
  const row = (seq: number) => page.locator(`[data-message-seq="${String(seq)}"]`);
  const toLatest = page.getByRole('button', { name: t('chat.feed.backToLatest') });
  for (const { target, copy } of [
    { target: 40, copy: 71 },
    { target: 3, copy: 72 },
  ]) {
    for (let press = 1; press <= 2; press += 1) {
      await toLatest.click();
      await row(copy)
        .getByRole('link', { name: t('chat.feed.forwardedOpen') })
        .click();
      await expect(page).toHaveURL(channel.linkTo(target));
      await expect(row(target)).toBeInViewport({ ratio: 1 });
    }
  }

  // The second press has left nothing in the browser's history.
  await page.goBack();
  await expect(page).toHaveURL(channel.linkTo(40));
  await expect(row(40)).toBeInViewport({ ratio: 1 });
});

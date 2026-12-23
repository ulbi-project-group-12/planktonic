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

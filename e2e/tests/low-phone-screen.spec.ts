import {
  expectAttachmentsInside,
  expectEndKeptWhenTurned,
  expectOneRowComposer,
  expectRoomForTheFeed,
  LOW_SCREENS,
  MESSAGES,
} from '../support/low-phone-screen.js';
import { t } from '../support/messages.js';
import { expect, test } from '../support/test.js';
import {
  bodyOf,
  createChannel,
  disposeUnreadChannels,
  markAllReadWithOnePress,
} from '../support/unread-channel.js';

/** UL-853: on a low phone screen the channel feed had no height and Send was cut off. */

test.afterEach(disposeUnreadChannels);

for (const viewport of LOW_SCREENS) {
  test.describe(`${String(viewport.width)}×${String(viewport.height)}`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });

    test('the feed and Send fit, and stay while the reply grows', async ({ page, baseURL }) => {
      const channel = await createChannel(baseURL!);
      await channel.fillTo(MESSAGES);
      await expectRoomForTheFeed(page, channel, t);

      // A dialog opened from the menu gives the focus back to it.
      const more = page.getByRole('button', { name: t('channel.view.more') });
      await more.tap();
      await page.getByRole('menuitem', { name: t('channel.members'), exact: true }).tap();
      const dialog = page.getByRole('dialog', { name: t('channel.membersTitle') });
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(more).toBeFocused();

      await markAllReadWithOnePress(page, t);

      const draft = Array.from({ length: 6 }, (_, line) => `Line ${String(line + 1)}`).join('\n');
      const input = page.getByRole('combobox', { name: t('chat.composer.label'), exact: true });
      await input.fill(draft);
      await expect(
        page
          .getByRole('log', { name: t('chat.feed.label') })
          .getByText(bodyOf(MESSAGES), { exact: true }),
      ).toBeInViewport();

      await page.setViewportSize({ width: 667, height: 331 });
      await expect(input).toHaveValue(draft);

      await page.setViewportSize(viewport);
      await input.fill('');
      await expectAttachmentsInside(page, t);
    });
  });
}

test.describe('667×331, landscape', () => {
  test.use({ viewport: { width: 667, height: 331 }, hasTouch: true, isMobile: true });

  test('the composer is one row and a message stays on the screen', async ({ page, baseURL }) => {
    const channel = await createChannel(baseURL!);
    await channel.fillTo(MESSAGES);
    await expectOneRowComposer(page, channel, t);
    await expectAttachmentsInside(page, t);
  });
});

test.describe('390×844, turned there and back', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('a long draft does not take the reader off the end', async ({ page, baseURL }) => {
    const channel = await createChannel(baseURL!);
    await channel.fillTo(MESSAGES);
    await expectEndKeptWhenTurned(page, channel, t);
  });
});

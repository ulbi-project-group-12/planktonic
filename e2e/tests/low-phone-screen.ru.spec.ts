import { expectRoomForTheFeed, MESSAGES } from '../support/low-phone-screen.js';
import { submitPasswordLogin } from '../support/login.js';
import { translator } from '../support/messages.js';
import { seedUsers } from '../support/seed-users.js';
import { expect, test } from '@playwright/test';
import { createChannel, disposeUnreadChannels } from '../support/unread-channel.js';

/** UL-853 in Russian, whose longer texts decide the height of the unread bar. */

const ru = translator('ru');

test.use({
  storageState: { cookies: [], origins: [] },
  viewport: { width: 360, height: 560 },
  hasTouch: true,
  isMobile: true,
});

test.afterEach(disposeUnreadChannels);

test('360×560: the feed and Send fit in Russian', async ({ page, baseURL }) => {
  const channel = await createChannel(baseURL!);
  await channel.fillTo(MESSAGES);
  await page.goto('/login');
  await submitPasswordLogin(page, seedUsers.member, ru);
  await expect(page).not.toHaveURL(/\/login/);
  await expectRoomForTheFeed(page, channel, ru);
});

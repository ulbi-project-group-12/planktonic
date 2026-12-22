import { expect, test } from '@playwright/test';
import { expectRoomForTheFeed, MESSAGES } from '../support/low-phone-screen.js';
import { translator } from '../support/messages.js';
import { seedUsers } from '../support/seed-users.js';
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
  // A sign-in saves its language on an account that has none (UL-451), and the other tests read
  // this seed user's screens in English: sign in through the api in English, then show the profile
  // as Russian to this page only.
  const saved = await page.request.post('/api/auth/login', {
    data: { email: seedUsers.member.email, password: seedUsers.member.password },
    headers: { 'accept-language': 'en' },
  });
  expect(saved.status()).toBe(200);
  await page.route('**/api/auth/me', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const me = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, json: { ...me, locale: 'ru' } });
  });

  await expectRoomForTheFeed(page, channel, ru, 'ru');
});

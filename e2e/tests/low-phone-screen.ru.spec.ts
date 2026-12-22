import { expect, test } from '@playwright/test';
import { expectRoomForTheFeed, MESSAGES } from '../support/low-phone-screen.js';
import { submitPasswordLogin } from '../support/login.js';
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

test('360×560: the feed and Send fit in Russian', async ({ page, baseURL, request }) => {
  const channel = await createChannel(baseURL!);
  await channel.fillTo(MESSAGES);
  // A sign-in saves its language on an account that has none (UL-451), and the other tests read
  // this seed user's screens in English: sign in once in English first, then show the profile as
  // Russian to this page only.
  const saved = await request.post('/api/auth/login', {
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

  await page.goto('/login');
  await submitPasswordLogin(page, seedUsers.member, ru);
  await expect(page).not.toHaveURL(/\/login/);
  await expectRoomForTheFeed(page, channel, ru, 'ru');
});

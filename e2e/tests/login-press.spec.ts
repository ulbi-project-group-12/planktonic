import { expect, type Locator, type Page, test } from '@playwright/test';
import { t } from '../support/messages.js';

// A press on the sign-in page must survive what arrives while the button is held (UL-836, UL-749).
// Both web providers are off on the api (playwright.config.ts), so neither reaches the first HTML
// or is requested after hydration. The window keeps the card centred so links below move too.
test.use({
  storageState: { cookies: [], origins: [] },
  viewport: { width: 1920, height: 1080 },
});
test('server HTML omits off providers', async ({ request }) => {
  for (const path of ['/login', '/register']) {
    const response = await request.get(path);
    expect(response.ok()).toBe(true);
    expect(await response.text()).not.toMatch(
      /data-testid="google-sign-in"|policies\.google\.com\/terms|apple\.com\/legal/,
    );
  }
});

/** Presses `target` on a page whose providers are off and checks no provider nonce was requested. */
async function pressAcrossTheAnswer(page: Page, target: (page: Page) => Locator) {
  const nonceRequests: string[] = [];
  page.on('request', (request) => {
    if (/\/api\/auth\/(apple|google)\/nonce/.test(new URL(request.url()).pathname))
      nonceRequests.push(request.url());
  });
  await page.goto('/login');
  // Hydrated: the passkey button is enabled only by the browser.
  await expect(
    page.getByRole('button', { name: t('auth.login.passkey.button'), exact: true }),
  ).toBeEnabled();

  const link = target(page);
  await link.scrollIntoViewIfNeeded();
  const box = await link.boundingBox();
  if (!box) throw new Error('the target has no box');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.up();
  expect(nonceRequests).toEqual([]);
}

test('a press on the email link survives the providers answering', async ({ page }) => {
  await pressAcrossTheAnswer(page, (p) =>
    p.getByRole('link', { name: t('auth.login.emailLink'), exact: true }),
  );
  await expect(page).toHaveURL(/\/login\/email/, { timeout: 20_000 });
});

test('a press on the GitHub button survives the providers answering', async ({ page }) => {
  const started = page.waitForRequest(
    (request) => new URL(request.url()).pathname === '/api/auth/github',
    { timeout: 15_000 },
  );
  // Only the press is the subject: the sign-in itself is github-oauth.spec.ts.
  await page.route('**/api/auth/github', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<h1>stand-in</h1>' }),
  );
  await pressAcrossTheAnswer(page, (p) => p.getByRole('link', { name: t('auth.login.github') }));
  await started;
});

test('a press on the sign-up link below the card survives the providers answering', async ({
  page,
}) => {
  await pressAcrossTheAnswer(page, (p) =>
    p.getByRole('link', { name: t('auth.login.register'), exact: true }),
  );
  await expect(page).toHaveURL(/\/register/, { timeout: 20_000 });
});

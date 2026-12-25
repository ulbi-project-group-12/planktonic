import { expect, type Locator, type Page, test } from '@playwright/test';
import { t } from '../support/messages.js';

// A press on the sign-in page must survive what arrives while the button is held (UL-836): a
// block that appears, vanishes or changes height moves the target, and the release lands elsewhere.
// The window is tall enough for the card to be centred, where a block below a link moves it too.
// The stand's api has Google on, with a fake client id, and Apple off (playwright.config.ts). Reused
// servers (E2E_REUSE_SERVERS=true) must be started with the same providers.
test.use({
  storageState: { cookies: [], origins: [] },
  viewport: { width: 1920, height: 1080 },
});

test('server HTML has the provider that is on and leaves out the one that is off', async ({
  request,
}) => {
  for (const path of ['/login', '/register']) {
    const response = await request.get(path);
    expect(response.ok()).toBe(true);
    const html = await response.text();
    expect(html).toContain('data-testid="google-sign-in"');
    expect(html).toContain('policies.google.com/terms');
    expect(html).not.toContain('apple.com/legal');
  }
});

/** Presses `target`, lets the Google nonce answer 503 mid-press, then releases. */
async function pressAcrossTheAnswer(page: Page, target: (page: Page) => Locator) {
  let answer = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route('**/api/auth/google/nonce', async (route) => {
    await held;
    await route.fulfill({
      status: 503,
      json: { statusCode: 503, code: 'auth.external_unavailable', message: '', error: '' },
    });
  });
  const appleRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/auth/apple/nonce')) appleRequests.push(request.url());
  });

  const asked = page.waitForRequest('**/api/auth/google/nonce');
  await page.goto('/login');
  await asked;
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
  answer();
  await expect(
    page.getByRole('button', { name: t('common.actions.retry'), exact: true }),
  ).toBeVisible();
  // The error took the button's place: nothing moved under the pointer.
  expect(await link.boundingBox()).toEqual(box);
  await page.mouse.up();
  expect(appleRequests).toEqual([]);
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

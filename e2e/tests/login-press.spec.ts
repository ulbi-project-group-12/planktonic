import { expect, type APIRequestContext, type Locator, type Page, test } from '@playwright/test';
import { t } from '../support/messages.js';

// A press on the sign-in page must survive what arrives while the button is held (UL-836, UL-749).
// The dedicated stand turns both web providers off on the api (playwright.config.ts). When servers
// are reused (E2E_REUSE_SERVERS=true), assertions follow the providers the running api reports.
test.use({
  storageState: { cookies: [], origins: [] },
  viewport: { width: 1920, height: 1080 },
});

const apiBase = `http://127.0.0.1:${process.env.E2E_API_PORT ?? '3101'}`;

async function apiProviders(
  request: APIRequestContext,
): Promise<{ google: boolean; apple: boolean }> {
  const response = await request.get(`${apiBase}/api/auth/web-providers`);
  expect(response.ok()).toBe(true);
  const data: unknown = await response.json();
  if (typeof data !== 'object' || data === null || !('google' in data) || !('apple' in data)) {
    throw new Error('Unexpected /api/auth/web-providers response');
  }
  return { google: data.google === true, apple: data.apple === true };
}

test('server HTML renders only providers enabled by the api', async ({ request }) => {
  const cfg = await apiProviders(request);
  for (const path of ['/login', '/register']) {
    const response = await request.get(path);
    expect(response.ok()).toBe(true);
    const html = await response.text();
    expect(html.includes('data-testid="google-sign-in"')).toBe(cfg.google);
    expect(html.includes('policies.google.com/terms')).toBe(cfg.google);
    expect(html.includes('apple.com/legal')).toBe(cfg.apple);
  }
});

/** Presses `target` on the page and checks nonce traffic matches the providers state on the api. */
async function pressAcrossTheAnswer(page: Page, target: (page: Page) => Locator) {
  const cfg = await apiProviders(page.context().request);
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
  if (!cfg.google && !cfg.apple) expect(nonceRequests).toEqual([]);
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

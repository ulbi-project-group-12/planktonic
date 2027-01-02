import { expect, test } from '@playwright/test';
import { t } from '../support/messages.js';

// The GitHub sign-in button is a plain anchor to the api's start route (UL-160): a full
// navigation follows the redirect chain. These checks do not depend on the OAuth app secrets:
// with none configured the start route redirects back to the done page with an error fragment,
// which is itself a correct behavior of the flow.
test.use({ storageState: { cookies: [], origins: [] } });

test('the login screen links to the GitHub sign-in start', async ({ page }) => {
  await page.goto('/login');

  const button = page.getByRole('link', { name: t('auth.login.github') });
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute('href', '/api/auth/github');
});

test('the register screen links to the GitHub sign-in start', async ({ page }) => {
  await page.goto('/register');

  const button = page.getByRole('link', { name: t('auth.register.github') });
  await expect(button).toBeVisible();
  // The page asks for the consent, so the link carries the versions of both texts (UL-956).
  await expect(button).toHaveAttribute(
    'href',
    /^\/api\/auth\/github\?privacyPolicyVersion=[\d-]+&termsVersion=[\d.]+$/,
  );
});

test('the return address rides the start link', async ({ page }) => {
  await page.goto('/login?next=%2Fworkspaces');

  await expect(page.getByRole('link', { name: t('auth.login.github') })).toHaveAttribute(
    'href',
    '/api/auth/github?next=%2Fworkspaces',
  );
});

test('following the button leaves the login screen (or explains, with no secrets configured)', async ({
  page,
}) => {
  // The flow is checked up to our own boundary: github.com is never opened. Playwright does not
  // intercept the target of a redirect, so the start route's answer is read here instead.
  let authorize: URL | undefined;
  let startStatus: number | undefined;
  await page.route(
    (url) => url.pathname === '/api/auth/github',
    async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      startStatus = response.status();
      const location = response.headers().location ?? '';
      if (!location.startsWith('https://github.com/')) {
        await route.fulfill({ response });
        return;
      }
      authorize = new URL(location);
      await route.fulfill({ contentType: 'text/html', body: '<h1>GitHub stand-in</h1>' });
    },
  );
  await page.goto('/login');
  // Fails here, by name, when the press never becomes a navigation (UL-836).
  await Promise.all([
    page.waitForRequest((request) => new URL(request.url()).pathname === '/api/auth/github', {
      timeout: 10_000,
    }),
    page.getByRole('link', { name: t('auth.login.github') }).click(),
  ]);

  // With the OAuth app configured the start route sends the browser to GitHub. Without it the
  // api sends the flow back to the done page, which strips the error fragment as it reads it:
  // assert the stable outcome — the page itself and its visible explanation.
  const standIn = page.getByRole('heading', { name: 'GitHub stand-in' });
  const failed = page.getByRole('heading', { name: t('auth.github.landing.failed'), level: 1 });
  await expect(standIn.or(failed)).toBeVisible();
  // The stand-in replaces the answer, so check that a browser would have followed the real one.
  expect(startStatus, 'the start route answers with a redirect').toBe(302);
  if (authorize) {
    expect(authorize.pathname).toBe('/login/oauth/authorize');
    expect(authorize.searchParams.get('client_id')).toBeTruthy();
    expect(authorize.searchParams.get('redirect_uri')).toContain('/api/auth/github/');
    expect(authorize.searchParams.get('state')).toBeTruthy();
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    return;
  }
  await expect(page).toHaveURL(/\/login\/github/);
  await expect(failed).toBeVisible();
  await expect(
    page.getByRole('button', { name: t('auth.github.landing.backToLogin') }),
  ).toBeVisible();
});

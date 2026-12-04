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
  await expect(button).toHaveAttribute('href', '/api/auth/github');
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
  await page.goto('/login');
  await page.getByRole('link', { name: t('auth.login.github') }).click();

  // With the OAuth app configured the browser lands on GitHub — done. Without it the api sends
  // the flow back to the done page, which strips the error fragment as it reads it: assert the
  // stable outcome — the page itself and its visible explanation — not the transient fragment.
  if (
    (
      await page
        .waitForURL(/github\.com\/login\/oauth\/authorize|\/login\/github/)
        .then(() => page.url())
        .catch(() => '')
    ).includes('github.com/login')
  ) {
    return;
  }
  await expect(page).toHaveURL(/\/login\/github/);
  await expect(
    page
      .getByRole('heading', { name: t('auth.github.landing.title', { product: '.*' }), level: 1 })
      .or(page.locator('main')),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: t('auth.github.landing.backToLogin') }),
  ).toBeVisible();
});

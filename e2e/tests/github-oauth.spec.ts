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

  // Two correct outcomes: github.com when the server knows the OAuth app, or the done page's
  // error fragment when it does not. Anything else (a dead JSON page, a crash) fails the test.
  await expect(page).toHaveURL(/github\.com\/login\/oauth\/authorize|\/login\/github#error=/);
});

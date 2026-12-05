import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { userMenu } from '../support/login.js';
import { signInCodeOf, signInLinkOf } from '../support/mailpit.js';
import { t } from '../support/messages.js';

// Passwordless sign-in (UL-458) read back from Mailpit (UL-466). The subject is signing in, so
// each test starts as a guest instead of reusing the seed member's saved session.
test.use({ storageState: { cookies: [], origins: [] } });

/**
 * A fresh account registered through the api: the registration form is covered by
 * auth-flow.spec.ts, and a throwaway account keeps the seed users' passwords untouched (the first
 * email sign-in into an unconfirmed account makes it passwordless, docs/mail.md).
 */
async function registerFreshUser(request: APIRequestContext) {
  const id = randomUUID().replaceAll('-', '').slice(0, 12);
  const user = {
    name: `Eml${id}`,
    email: `e2e-eml-${id}@users.invalid`,
    password: `e2e-passphrase-${id}`,
  };
  const response = await request.post('/api/auth/register', {
    data: { ...user, confirmPassword: user.password },
  });
  expect(response.status()).toBe(201);
  return user;
}

/** Requests the letter through the real form, starting from the password sign-in page. */
async function requestSignInLetter(page: Page, email: string): Promise<void> {
  await page.goto('/login');
  await page.getByRole('link', { name: t('auth.login.emailLink'), exact: true }).click();
  await expect(
    page.getByRole('heading', { name: t('auth.emailLink.request.title'), level: 1 }),
  ).toBeVisible();
  await page.getByLabel(t('auth.fields.email'), { exact: true }).fill(email);
  await page.getByRole('button', { name: t('auth.emailLink.request.submit'), exact: true }).click();
  await expect(
    page.getByRole('heading', { name: t('auth.emailLink.sent.title'), level: 1 }),
  ).toBeVisible();
}

/** A fresh account has no workspace yet, so a new session lands on workspace creation. */
async function expectSignedIn(page: Page, name: string): Promise<void> {
  await expect(page).toHaveURL(/\/workspaces\/create/);
  await expect(
    page.getByRole('heading', { name: t('workspace.create.titleName'), level: 1 }),
  ).toBeVisible();
  await expect(userMenu(page, name)).toBeVisible();
}

test('signs in with the link from the email', async ({ page, request }) => {
  const user = await registerFreshUser(request);
  await requestSignInLetter(page, user.email);

  // Opening the link spends nothing; the token goes to the api only on the button press.
  await page.goto(await signInLinkOf(user.email));
  await page.getByRole('button', { name: t('auth.emailLink.landing.submit'), exact: true }).click();

  await expectSignedIn(page, user.name);
});

test('signs in with the code from the email', async ({ page, request }) => {
  const user = await registerFreshUser(request);
  await requestSignInLetter(page, user.email);

  // The person stays on the "check your email" screen and types the code from the letter.
  const code = await signInCodeOf(user.email);
  await page.getByLabel(t('auth.emailLink.sent.codeLabel'), { exact: true }).fill(code);
  await page.getByRole('button', { name: t('auth.emailLink.sent.submit'), exact: true }).click();

  await expectSignedIn(page, user.name);
});

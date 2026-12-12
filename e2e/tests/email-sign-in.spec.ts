import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { userMenu } from '../support/login.js';
import { signInCodeOf, signInLinkOf, verificationLinkOf } from '../support/mailpit.js';
import { currentTotp } from '../support/totp.js';
import { resetVerificationLetterQuota } from '../support/rate-limits.js';
import { localeName, t, translator } from '../support/messages.js';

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
  // The suite registers more accounts than one client's letter quota allows; see the helper.
  await resetVerificationLetterQuota();
  const response = await request.post('/api/auth/register', {
    data: { ...user, confirmPassword: user.password },
  });
  expect(response.status()).toBe(201);
  return user;
}

async function confirmEmail(request: APIRequestContext, email: string): Promise<void> {
  const link = await verificationLinkOf(email);
  const token = new URL(link).hash.slice(1);
  const response = await request.post('/api/auth/verify-email', { data: { token } });
  expect(response.status()).toBe(200);
}

/** Enables TOTP through the api, so the browser test itself starts at the emailed link. */
async function enableTwoFactor(
  request: APIRequestContext,
  user: { email: string; password: string },
): Promise<string> {
  const login = await request.post('/api/auth/login', {
    data: { email: user.email, password: user.password },
  });
  expect(login.status()).toBe(200);
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { authorization: `Bearer ${accessToken}` };
  // UL-484: enabling 2FA needs a recent re-authentication of the session.
  const reauth = await request.post('/api/auth/reauth', {
    headers,
    data: { password: user.password },
  });
  expect(reauth.status()).toBe(200);
  const setup = await request.post('/api/auth/two-factor/setup', { headers });
  expect(setup.status()).toBe(200);
  const { secret } = (await setup.json()) as { secret: string };
  const confirm = await request.post('/api/auth/two-factor/confirm', {
    headers,
    data: { code: currentTotp(secret) },
  });
  expect(confirm.status()).toBe(200);
  const { recoveryCodes } = (await confirm.json()) as { recoveryCodes: string[] };
  expect(recoveryCodes).toHaveLength(10);
  return recoveryCodes[0]!;
}

/** Requests the letter through the real form, starting from the password sign-in page. */
async function requestSignInLetter(page: Page, email: string): Promise<void> {
  await page.goto('/login');
  // A click that lands while the login page is still hydrating (it loads the passkey sign-in,
  // UL-531) can be dropped: click again until the email-link page opens.
  const heading = page.getByRole('heading', { name: t('auth.emailLink.request.title'), level: 1 });
  await expect(async () => {
    if (await heading.isVisible()) return;
    await page.getByRole('link', { name: t('auth.login.emailLink'), exact: true }).click();
    await expect(heading).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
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
  // Do not confirm the address, but wait for the registration letter first: on a cold local
  // Mailpit two simultaneous SMTP handshakes can outlast the api's 10-second mail timeout.
  await verificationLinkOf(user.email);
  await requestSignInLetter(page, user.email);

  // Opening the link spends nothing; the token goes to the api only on the button press.
  await page.goto(await signInLinkOf(user.email));
  await page.getByRole('button', { name: t('auth.emailLink.landing.submit'), exact: true }).click();

  await expectSignedIn(page, user.name);
});

test('signs in with the code from the email', async ({ page, request }) => {
  const user = await registerFreshUser(request);
  // As above: wait for, but do not use, the registration letter before the second concurrent mail.
  await verificationLinkOf(user.email);
  await requestSignInLetter(page, user.email);

  // The person stays on the "check your email" screen and types the code from the letter.
  const code = await signInCodeOf(user.email);
  await page.getByLabel(t('auth.emailLink.sent.codeLabel'), { exact: true }).fill(code);
  await page.getByRole('button', { name: t('auth.emailLink.sent.submit'), exact: true }).click();

  await expectSignedIn(page, user.name);
});

test('requires the second factor after the emailed link and only then signs in', async ({
  page,
  request,
}) => {
  const user = await registerFreshUser(request);
  await confirmEmail(request, user.email);
  const recoveryCode = await enableTwoFactor(request, user);
  await requestSignInLetter(page, user.email);

  await page.goto(await signInLinkOf(user.email));
  await page.getByRole('button', { name: t('auth.emailLink.landing.submit'), exact: true }).click();

  const factor = page.getByLabel(t('auth.login.twoFactor.code'), { exact: true });
  await expect(factor).toBeVisible();
  await expect(userMenu(page, user.name)).toBeHidden();

  await factor.fill(recoveryCode);
  await page.getByRole('button', { name: t('auth.login.twoFactor.submit'), exact: true }).click();
  await expectSignedIn(page, user.name);
});

test('keeps the second-factor step when switching the theme or interface language', async ({
  page,
  request,
}) => {
  const user = await registerFreshUser(request);
  await confirmEmail(request, user.email);
  const recoveryCode = await enableTwoFactor(request, user);
  await requestSignInLetter(page, user.email);

  await page.goto(await signInLinkOf(user.email));
  await page.getByRole('button', { name: t('auth.emailLink.landing.submit'), exact: true }).click();
  await expect(page.getByLabel(t('auth.login.twoFactor.code'), { exact: true })).toBeVisible();

  // Theme switching is purely local, and the language switch must refresh server-rendered text
  // in place. Navigating away here would drop the one-time login challenge held by the form.
  await page.getByRole('button', { name: 'Color theme', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Dark', exact: true }).click();
  await expect(page.getByLabel(t('auth.login.twoFactor.code'), { exact: true })).toBeVisible();
  await page.getByRole('link', { name: localeName('ru'), exact: true }).click();

  const ru = translator('ru');
  await expect(
    page.getByRole('heading', { name: ru('auth.login.twoFactor.title'), level: 1 }),
  ).toBeVisible();
  const factor = page.getByLabel(ru('auth.login.twoFactor.code'), { exact: true });
  await expect(factor).toBeVisible();

  await factor.fill(recoveryCode);
  await page.getByRole('button', { name: ru('auth.login.twoFactor.submit'), exact: true }).click();
  await expect(page).toHaveURL(/\/workspaces\/create/);
  // After sign-in the account's own saved language takes precedence over the guest cookie again.
  await expect(userMenu(page, user.name)).toBeVisible();
});

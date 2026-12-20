import { expect, type Page, test } from '@playwright/test';
import { confirmEmail, enableTwoFactor, registerFreshUser } from '../support/fresh-user.js';
import { userMenu } from '../support/login.js';
import { signInCodeOf, signInLinkOf, verificationLinkOf } from '../support/mailpit.js';
import { localeName, t, translator } from '../support/messages.js';

// Passwordless sign-in (UL-458) read back from Mailpit (UL-466). The subject is signing in, so
// each test starts as a guest instead of reusing the seed member's saved session.
test.use({ storageState: { cookies: [], origins: [] } });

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

import { expect, type Page, test } from '@playwright/test';
import { confirmEmail, enableTwoFactor, registerFreshUser } from '../support/fresh-user.js';
import { userMenu } from '../support/login.js';
import {
  passwordChangedNoticeOf,
  passwordResetLinkOf,
  verificationLinkOf,
} from '../support/mailpit.js';
import { resetPasswordResetQuota } from '../support/rate-limits.js';
import { t } from '../support/messages.js';

// Password reset (UL-754) through the real pages and the real letter, read back from Mailpit.
// The subject is a guest who forgot the password, so each test starts without a saved session.
test.use({ storageState: { cookies: [], origins: [] } });

test.beforeEach(async () => {
  await resetPasswordResetQuota();
});

/** A fresh account has no workspace yet, so a new session lands on workspace creation. */
async function expectSignedIn(page: Page, name: string): Promise<void> {
  await expect(page).toHaveURL(/\/workspaces\/create/);
  await expect(
    page.getByRole('heading', { name: t('workspace.create.titleName'), level: 1 }),
  ).toBeVisible();
  await expect(userMenu(page, name)).toBeVisible();
}

/** Requests the reset letter through the real form, starting from the password sign-in page. */
async function requestResetLetter(page: Page, email: string): Promise<void> {
  await page.goto('/login');
  // A click that lands while the login page is still hydrating (it loads the passkey sign-in,
  // UL-531) can be dropped: click again until the forgot-password page opens.
  const heading = page.getByRole('heading', { name: t('auth.forgotPassword.title'), level: 1 });
  await expect(async () => {
    if (await heading.isVisible()) return;
    await page
      .getByRole('link', { name: t('auth.login.form.forgotPassword'), exact: true })
      .click();
    await expect(heading).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
  await page.getByLabel(t('auth.fields.email'), { exact: true }).fill(email);
  await page.getByRole('button', { name: t('auth.forgotPassword.submit'), exact: true }).click();
  await expect(
    page.getByRole('heading', { name: t('auth.forgotPassword.sent.title'), level: 1 }),
  ).toBeVisible();
}

/** Chooses the new password on the emailed link's page and submits it. */
async function resetPasswordThroughLink(page: Page, link: string, password: string): Promise<void> {
  await page.goto(link);
  const passwordField = page.getByLabel(t('auth.resetPassword.password'), { exact: true });
  await expect(passwordField).toBeVisible();
  // The token is read from the fragment and dropped from the address bar at once: it must not
  // linger in the visible URL, the history or the access logs of anything the page loads next.
  expect(page.url()).not.toContain('#');
  await passwordField.fill(password);
  await page.getByLabel(t('auth.resetPassword.confirmPassword'), { exact: true }).fill(password);
  await page.getByRole('button', { name: t('auth.resetPassword.submit'), exact: true }).click();
  await expect(
    page.getByRole('heading', { name: t('auth.resetPassword.success.title'), level: 1 }),
  ).toBeVisible();
}

test('resets a forgotten password through the emailed link', async ({ page, request }) => {
  const user = await registerFreshUser(request, 'pwr');
  // Wait for the registration letter first: on a cold local Mailpit two simultaneous SMTP
  // handshakes can outlast the api's 10-second mail timeout.
  await verificationLinkOf(user.email);
  await requestResetLetter(page, user.email);

  const newPassword = `${user.password}-reset`;
  await resetPasswordThroughLink(page, await passwordResetLinkOf(user.email), newPassword);
  // The notice is fire-and-forget: wait for it, so its SMTP session cannot overlap the next
  // registration's verification letter on a cold local Mailpit (support/mailpit.ts).
  await passwordChangedNoticeOf(user.email);

  // The success state does not sign the user in: they follow the explicit sign-in link.
  await page
    .getByRole('link', { name: t('auth.resetPassword.success.signIn'), exact: true })
    .click();
  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel(t('auth.fields.email'), { exact: true }).fill(user.email);
  await page.getByLabel(t('auth.fields.password'), { exact: true }).fill(newPassword);
  await page.getByRole('button', { name: t('auth.login.form.submit'), exact: true }).click();
  await expectSignedIn(page, user.name);

  // The old password no longer works, and the reset revoked every previous session.
  const oldLogin = await request.post('/api/auth/login', {
    data: { email: user.email, password: user.password },
  });
  expect(oldLogin.status()).toBe(401);
});

test('keeps two-factor authentication required after a password reset', async ({
  page,
  request,
}) => {
  const user = await registerFreshUser(request, 'pwr');
  await confirmEmail(request, user.email);
  const recoveryCode = await enableTwoFactor(request, user);
  await requestResetLetter(page, user.email);

  const newPassword = `${user.password}-reset`;
  await resetPasswordThroughLink(page, await passwordResetLinkOf(user.email), newPassword);

  // Signing in with the new password is not enough: the second factor survives the reset.
  await page.goto('/login');
  await page.getByLabel(t('auth.fields.email'), { exact: true }).fill(user.email);
  await page.getByLabel(t('auth.fields.password'), { exact: true }).fill(newPassword);
  await page.getByRole('button', { name: t('auth.login.form.submit'), exact: true }).click();

  const factor = page.getByLabel(t('auth.login.twoFactor.code'), { exact: true });
  await expect(factor).toBeVisible();
  await expect(userMenu(page, user.name)).toBeHidden();

  await factor.fill(recoveryCode);
  await page.getByRole('button', { name: t('auth.login.twoFactor.submit'), exact: true }).click();
  await expectSignedIn(page, user.name);
});

test('keeps the recovery form usable in dark theme at mobile width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/forgot-password');
  await page.getByRole('button', { name: 'Color theme', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Dark', exact: true }).click();

  await expect(
    page.getByRole('heading', { name: t('auth.forgotPassword.title'), level: 1 }),
  ).toBeVisible();
  const email = page.getByLabel(t('auth.fields.email'), { exact: true });
  await expect(email).toBeVisible();
  const submit = page.getByRole('button', { name: t('auth.forgotPassword.submit'), exact: true });
  await expect(submit).toBeVisible();
  const scrollWidth = await page.evaluate('document.documentElement.scrollWidth');
  expect(scrollWidth).toBeLessThanOrEqual(390);

  // Keyboard order: from the address the focus walks forward through the form controls.
  await email.focus();
  await page.keyboard.press('Tab');
  await expect(submit).toBeFocused();

  // The address need not belong to an account: the sent state is uniform by design.
  await email.fill('e2e-pwr-nobody@users.invalid');
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('heading', { name: t('auth.forgotPassword.sent.title'), level: 1 }),
  ).toBeVisible();
});

import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { submitPasswordLogin, userMenu } from '../support/login.js';
import { verificationLinkOf } from '../support/mailpit.js';
import { t } from '../support/messages.js';
import { resetVerificationLetterQuota } from '../support/rate-limits.js';
import { currentTotp } from '../support/totp.js';

// The test changes the sign-in path of its own throwaway account, so it starts as a guest and
// never touches the seed users.
test.use({ storageState: { cookies: [], origins: [] } });

async function registerFreshUser(request: APIRequestContext) {
  const id = randomUUID().replaceAll('-', '').slice(0, 12);
  const user = {
    name: `Tfa${id}`,
    email: `e2e-tfa-${id}@users.invalid`,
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

async function confirmEmail(page: Page, email: string): Promise<void> {
  await page.goto(await verificationLinkOf(email));
  await page.getByRole('button', { name: t('auth.verifyEmail.link.submit'), exact: true }).click();
  await expect(
    page.getByRole('heading', { name: t('auth.verifyEmail.link.confirmedTitle'), level: 1 }),
  ).toBeVisible();
}

async function expectSignedIn(page: Page, name: string): Promise<void> {
  await expect(page).toHaveURL(/\/workspaces\/create/);
  await expect(userMenu(page, name)).toBeVisible();
}

async function signOut(page: Page, name: string): Promise<void> {
  await userMenu(page, name).click();
  await page.getByRole('menuitem', { name: t('layout.header.userMenu.signOut') }).click();
  await expect(page).toHaveURL(/\/login(?:\?|$)/);
}

test('confirms the password, enables TOTP, signs in with backup codes and rejects their reuse', async ({
  page,
  request,
}) => {
  const user = await registerFreshUser(request);
  await confirmEmail(page, user.email);

  await page.goto('/login');
  await submitPasswordLogin(page, user);
  await expectSignedIn(page, user.name);

  await page.goto('/settings/security');
  await expect(
    page.getByRole('heading', { name: t('account.security.title'), level: 1 }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: t('account.security.actions.enable'), exact: true })
    .click();

  await page
    .getByRole('button', { name: t('account.security.wizard.haveApp'), exact: true })
    .click();

  // UL-484: the secret is issued only after the session confirms its owner. A wrong password is
  // refused in the modal; the right one closes it and the setup goes on by itself.
  const reauth = page.getByRole('dialog', { name: t('account.security.reauth.title') });
  await expect(reauth).toBeVisible();
  await expect(
    page.getByRole('img', { name: t('account.security.setup.qrAlt'), exact: true }),
  ).toBeHidden();
  const reauthPassword = reauth.getByLabel(t('account.security.reauth.password'), { exact: true });
  const reauthSubmit = reauth.getByRole('button', {
    name: t('account.security.reauth.submit'),
    exact: true,
  });
  await reauthPassword.fill(`${user.password}-wrong`);
  await reauthSubmit.click();
  await expect(reauth.getByRole('alert')).toContainText(t('errors.api.auth.reauth_invalid'));
  await reauthPassword.fill(user.password);
  await reauthSubmit.click();
  await expect(reauth).toBeHidden();

  await expect(
    page.getByRole('img', { name: t('account.security.setup.qrAlt'), exact: true }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: t('account.security.wizard.showManual'), exact: true })
    .click();
  const secret = await page.locator('code').first().textContent();
  expect(secret).toMatch(/^[A-Z2-9]{32}$/);
  await page
    .getByRole('button', { name: t('account.security.wizard.continue'), exact: true })
    .click();
  await page
    .getByLabel(t('account.security.setup.code'), { exact: true })
    .fill(currentTotp(secret!));
  await page.getByRole('button', { name: t('account.security.setup.submit'), exact: true }).click();

  await expect(
    page.getByRole('dialog', { name: t('account.security.wizard.recoveryTitle') }),
  ).toBeVisible();
  const recoveryCodes = (await page.locator('ol li').allTextContents())
    .map((code) => code.trim())
    .filter((code) => /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code));
  expect(recoveryCodes).toHaveLength(10);
  await page
    .getByRole('button', { name: t('account.security.recovery.saved'), exact: true })
    .click();
  await expect(page.getByText(recoveryCodes[0]!, { exact: true })).toBeHidden();

  await signOut(page, user.name);
  await submitPasswordLogin(page, user);
  await expect(page.getByLabel(t('auth.login.twoFactor.code'), { exact: true })).toBeVisible();

  await page.getByLabel(t('auth.login.twoFactor.code'), { exact: true }).fill(recoveryCodes[0]!);
  await page.getByRole('button', { name: t('auth.login.twoFactor.submit'), exact: true }).click();
  await expectSignedIn(page, user.name);

  // The same recovery code cannot open the next login, but another unused one can.
  await signOut(page, user.name);
  await submitPasswordLogin(page, user);
  const factor = page.getByLabel(t('auth.login.twoFactor.code'), { exact: true });
  await factor.fill(recoveryCodes[0]!);
  await page.getByRole('button', { name: t('auth.login.twoFactor.submit'), exact: true }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: t('auth.login.form.failed') }),
  ).toContainText(t('errors.api.auth.two_factor_invalid'));

  await factor.fill(recoveryCodes[1]!);
  await page.getByRole('button', { name: t('auth.login.twoFactor.submit'), exact: true }).click();
  await expectSignedIn(page, user.name);
});

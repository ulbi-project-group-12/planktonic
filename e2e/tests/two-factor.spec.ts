import { expect, test } from '@playwright/test';
import { expectSignedIn, signOut, submitPasswordLogin } from '../support/login.js';
import { t } from '../support/messages.js';
import {
  confirmEmail,
  enableTotpThroughSettings,
  registerFreshUser,
} from '../support/two-factor.js';

// The test changes the sign-in path of its own throwaway account, so it starts as a guest and
// never touches the seed users.
test.use({ storageState: { cookies: [], origins: [] } });

test('confirms the password, enables TOTP, signs in with backup codes and rejects their reuse', async ({
  page,
  request,
}) => {
  const user = await registerFreshUser(request);
  await confirmEmail(page, user.email);

  await page.goto('/login');
  await submitPasswordLogin(page, user);
  await expectSignedIn(page, user.name);

  const { recoveryCodes } = await enableTotpThroughSettings(page, user);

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

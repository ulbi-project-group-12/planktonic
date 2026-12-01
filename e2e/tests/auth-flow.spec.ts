import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { submitPasswordLogin, userMenu } from '../support/login.js';
import { t } from '../support/messages.js';

// This test is the explicit check of the login form itself, so it intentionally starts as a
// guest even though the chromium project reuses the seed user's saved state by default.
test.use({ storageState: { cookies: [], origins: [] } });

test('registration, sign-in, protected page and sign-out', async ({ page }) => {
  const id = randomUUID().replaceAll('-', '').slice(0, 12);
  const user = {
    // UserName is limited to 15 characters; 3 + 12 fits exactly.
    name: `E2E${id}`,
    email: `e2e-${id}@users.invalid`,
    password: `e2e-passphrase-${id}`,
  };

  await page.goto('/register');
  await page.getByLabel(t('auth.register.form.name'), { exact: true }).fill(user.name);
  await page.getByLabel(t('auth.fields.email'), { exact: true }).fill(user.email);
  await page.getByLabel(t('auth.fields.password'), { exact: true }).fill(user.password);
  await page
    .getByLabel(t('auth.register.form.confirmPassword'), { exact: true })
    .fill(user.password);
  await page.getByRole('checkbox', { name: t('auth.register.form.terms') }).click();
  await page.getByRole('button', { name: t('auth.register.form.submit') }).click();

  await expect(page).toHaveURL(/\/login/);
  await submitPasswordLogin(page, user);

  // A new account has no workspace yet, so sign-in lands on the creation step behind the gate.
  await expect(page).toHaveURL(/\/workspaces\/create/);
  await expect(
    page.getByRole('heading', { name: t('workspace.create.titleName'), level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: t('workspace.create.name') })).toBeVisible();

  await userMenu(page, user.name).click();
  await page.getByRole('menuitem', { name: t('layout.header.userMenu.signOut') }).click();
  await expect(page).toHaveURL(/\/login/);

  await page.goto('/workspaces');
  await expect(page).toHaveURL(/\/login/);
});

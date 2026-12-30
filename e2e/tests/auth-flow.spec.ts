import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { submitPasswordLogin, userMenu } from '../support/login.js';
import { verificationLinkOf } from '../support/mailpit.js';
import { t } from '../support/messages.js';

// This test is the explicit check of the login form itself, so it intentionally starts as a
// guest even though the chromium project reuses the seed user's saved state by default.
test.use({ storageState: { cookies: [], origins: [] } });

test('pages and the service worker carry the security headers', async ({ request }) => {
  const policy = "frame-ancestors 'none'; object-src 'none'; base-uri 'self'";
  const common = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
  };

  const login = await request.get('/login');
  expect(login.headers()).toMatchObject({ ...common, 'content-security-policy': policy });

  // The root too: a source pattern can easily miss it.
  const root = await request.get('/');
  expect(root.headers()).toMatchObject({ ...common, 'content-security-policy': policy });

  // The worker's own entry wins over the one for every path, and keeps the shared rules.
  const worker = await request.get('/sw.js');
  expect(worker.headers()).toMatchObject({
    ...common,
    'content-security-policy': `default-src 'self'; script-src 'self'; ${policy}`,
    'cache-control': 'no-cache, no-store, must-revalidate',
  });
});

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
  await page
    .getByRole('checkbox', {
      name: `${t('auth.register.form.termsPrefix')} ${t('auth.register.form.termsLink')}`,
    })
    .click();
  await page.getByRole('button', { name: t('auth.register.form.submit') }).click();

  await expect(page).toHaveURL(/\/login/);
  await submitPasswordLogin(page, user);

  // The account is registered but its address is not confirmed yet (UL-158): the session gate
  // sends it to the confirmation screen instead of the app, as the api would refuse the rest.
  await expect(page).toHaveURL(/\/verify-email/);
  await expect(
    page.getByRole('heading', { name: t('auth.verifyEmail.confirm.title'), level: 1 }),
  ).toBeVisible();

  // The letter the registration sent carries the link; the token rides in its fragment.
  const link = await verificationLinkOf(user.email);
  await page.goto(link);

  // Opening the letter's link spends nothing: the token goes only on the button press.
  await page.getByRole('button', { name: t('auth.verifyEmail.link.submit'), exact: true }).click();
  await expect(
    page.getByRole('heading', { name: t('auth.verifyEmail.link.confirmedTitle'), level: 1 }),
  ).toBeVisible();

  // Confirming the registration letter affirms this registration (UL-468): the password the
  // account registered with still signs in.
  await page.getByRole('button', { name: t('auth.verifyEmail.signIn'), exact: true }).click();
  await expect(page).toHaveURL(/\/login(?:\?|$)/);
  await submitPasswordLogin(page, user);

  // Confirmed now: the gate lets the fresh session through, and a fresh account lands on workspace
  // creation, as before.
  await expect(page).toHaveURL(/\/workspaces\/create/);
  await expect(
    page.getByRole('heading', { name: t('workspace.create.titleName'), level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: t('workspace.create.name') })).toBeVisible();

  await userMenu(page, user.name).click();
  await page.getByRole('menuitem', { name: t('layout.header.userMenu.signOut') }).click();
  await expect(page).toHaveURL(/\/login/);
  // The browser alone shows this page too. That the server ended the session: nothing to refresh.
  expect((await page.request.post('/api/auth/refresh')).status()).toBe(401);

  await page.goto('/workspaces');
  await expect(page).toHaveURL(/\/login/);
});

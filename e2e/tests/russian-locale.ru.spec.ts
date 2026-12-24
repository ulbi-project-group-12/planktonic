import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { submitPasswordLogin, userMenu } from '../support/login.js';
import { verificationLinkOf } from '../support/mailpit.js';
import { localeName, translator } from '../support/messages.js';

// Runs in the `chromium-ru` project (playwright.config.ts): the browser asks for Russian, so the
// app renders `apps/web/messages/ru` and every name below comes from that catalog (UL-467).
const ru = translator('ru');
const en = translator('en');

test.use({ storageState: { cookies: [], origins: [] } });

function uniqueUser() {
  const id = randomUUID().replaceAll('-', '').slice(0, 12);
  return {
    // UserName is limited to 15 characters; 3 + 12 fits exactly.
    name: `Rus${id}`,
    email: `e2e-ru-${id}@users.invalid`,
    password: `e2e-passphrase-${id}`,
  };
}

type User = ReturnType<typeof uniqueUser>;

async function expectLanguage(page: Page, locale: 'en' | 'ru'): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
}

/** Confirms the address from the registration letter (UL-158) on the Russian screens. */
async function confirmRegistration(page: Page, email: string): Promise<void> {
  await page.goto(await verificationLinkOf(email));
  await page.getByRole('button', { name: ru('auth.verifyEmail.link.submit'), exact: true }).click();
  await expect(
    page.getByRole('heading', { name: ru('auth.verifyEmail.link.confirmedTitle'), level: 1 }),
  ).toBeVisible();
  await page.getByRole('button', { name: ru('auth.verifyEmail.signIn'), exact: true }).click();
  await expect(page).toHaveURL(/\/login(?:\?|$)/);
}

/** Signs in on the Russian login form; a fresh account lands on workspace creation. */
async function signInInRussian(page: Page, user: User): Promise<void> {
  await expect(page.getByRole('heading', { name: ru('auth.login.title'), level: 1 })).toBeVisible();
  await submitPasswordLogin(page, user, ru);
  await expect(page).toHaveURL(/\/workspaces\/create/);
}

test('sign-in and the main screens are in Russian', async ({ page }) => {
  const user = uniqueUser();
  const slug = `ru-${user.name.slice(3, 13).toLowerCase()}`;

  // Sign-up and sign-in screens, as a guest whose browser asks for Russian.
  await page.goto('/login');
  await expectLanguage(page, 'ru');
  await expect(page.getByRole('heading', { name: ru('auth.login.title'), level: 1 })).toBeVisible();
  await page.getByRole('link', { name: ru('auth.login.register'), exact: true }).click();

  await expect(
    page.getByRole('heading', { name: ru('auth.register.title'), level: 1 }),
  ).toBeVisible();
  await page.getByLabel(ru('auth.register.form.name'), { exact: true }).fill(user.name);
  await page.getByLabel(ru('auth.fields.email'), { exact: true }).fill(user.email);
  await page.getByLabel(ru('auth.fields.password'), { exact: true }).fill(user.password);
  await page
    .getByLabel(ru('auth.register.form.confirmPassword'), { exact: true })
    .fill(user.password);
  await page
    .getByRole('checkbox', {
      name: `${ru('auth.register.form.termsPrefix')} ${ru('auth.register.form.termsLink')}`,
    })
    .click();
  await page.getByRole('button', { name: ru('auth.register.form.submit'), exact: true }).click();
  await expect(page).toHaveURL(/\/login/);

  await confirmRegistration(page, user.email);
  await signInInRussian(page, user);

  // Workspace creation, both steps, then the workspace itself.
  await expectLanguage(page, 'ru');
  await expect(
    page.getByRole('heading', { name: ru('workspace.create.titleName'), level: 1 }),
  ).toBeVisible();
  await expect(userMenu(page, user.name, ru)).toBeVisible();
  await page.getByRole('textbox', { name: ru('workspace.create.name') }).fill(user.name);
  await page.getByRole('textbox', { name: ru('workspace.create.slug') }).fill(slug);
  await page.getByRole('button', { name: ru('workspace.create.continue'), exact: true }).click();
  await expect(
    page.getByRole('heading', { name: ru('workspace.create.titleInvite'), level: 1 }),
  ).toBeVisible();
  await page.getByRole('button', { name: ru('workspace.create.open'), exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${slug}$`));
  await expect(page.getByText(ru('workspace.dashboard.address', { slug }))).toBeVisible();

  // The workspace list.
  await page.goto('/workspaces');
  await expect(
    page.getByRole('heading', { name: ru('workspace.list.title'), level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: new RegExp(user.name) })).toBeVisible();

  // The profile: registering in Russian saved Russian as the account's language (UL-451).
  await page.goto('/settings/profile');
  await expect(
    page.getByRole('heading', { name: ru('account.profile.title'), level: 1 }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: ru('account.profile.form.language'), exact: true }),
  ).toContainText(localeName('ru'));
});

test('the chosen language is saved in the profile and survives a reload', async ({
  page,
  browser,
}) => {
  const user = uniqueUser();
  const registered = await page.request.post('/api/auth/register', {
    data: { ...user, confirmPassword: user.password },
    // Registration saves the request's language as the account's (UL-451).
    headers: { 'Accept-Language': 'ru-RU' },
  });
  expect(registered.status()).toBe(201);

  await confirmRegistration(page, user.email);
  await signInInRussian(page, user);
  await expect(
    page.getByRole('heading', { name: ru('workspace.create.titleName'), level: 1 }),
  ).toBeVisible();

  // Signed in, the language field in the profile settings saves the choice to the profile
  // (PATCH /api/users/me) and re-renders the page in it without leaving it (UL-746).
  await page.goto('/settings/profile');
  await page
    .getByRole('button', { name: ru('account.profile.form.language'), exact: true })
    .click();
  await page.getByRole('option', { name: localeName('en'), exact: true }).click();
  const saved = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/users/me' &&
      response.request().method() === 'PATCH',
  );
  await page.getByRole('button', { name: ru('common.actions.save'), exact: true }).click();
  expect((await saved).ok()).toBe(true);
  await expect(
    page.getByRole('heading', { name: en('account.profile.title'), level: 1 }),
  ).toBeVisible();
  await expectLanguage(page, 'en');

  // A reload renders English on the server, though the browser still asks for Russian.
  await page.reload();
  await expectLanguage(page, 'en');
  await expect(
    page.getByRole('heading', { name: en('account.profile.title'), level: 1 }),
  ).toBeVisible();

  // The choice lives in the profile, not only in this browser's cookies: a fresh browser that
  // asks for Russian shows Russian to the guest, then English once this account signs in.
  const fresh = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    locale: 'ru-RU',
  });
  try {
    const other = await fresh.newPage();
    await other.goto('/login');
    await expectLanguage(other, 'ru');
    await signInInRussian(other, user);
    await expect(
      other.getByRole('heading', { name: en('workspace.create.titleName'), level: 1 }),
    ).toBeVisible();
    await expectLanguage(other, 'en');

    await other.goto('/settings/profile');
    await expect(
      other.getByRole('heading', { name: en('account.profile.title'), level: 1 }),
    ).toBeVisible();
    await expect(
      other.getByRole('button', { name: en('account.profile.form.language'), exact: true }),
    ).toContainText(localeName('en'));
  } finally {
    await fresh.close();
  }
});

test('the security enable action stays inside its card on a mobile viewport', async ({ page }) => {
  const user = uniqueUser();
  await page.setViewportSize({ width: 390, height: 844 });
  const registered = await page.request.post('/api/auth/register', {
    data: { ...user, confirmPassword: user.password },
    headers: { 'Accept-Language': 'ru-RU' },
  });
  expect(registered.status()).toBe(201);

  await confirmRegistration(page, user.email);
  await signInInRussian(page, user);
  await page.goto('/settings/security');

  const enable = page.getByRole('button', {
    name: ru('account.security.actions.enable'),
    exact: true,
  });
  const card = page.locator('section').filter({ has: enable });
  await expect(enable).toBeVisible();
  const enableBox = await enable.boundingBox();
  const cardBox = await card.boundingBox();
  if (!enableBox || !cardBox) throw new Error('security card geometry is unavailable');
  expect(enableBox.x).toBeGreaterThanOrEqual(cardBox.x);
  expect(enableBox.x + enableBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);

  await enable.click();
  await expect(
    page.getByRole('dialog', { name: ru('account.security.wizard.introTitle') }),
  ).toBeVisible();
});

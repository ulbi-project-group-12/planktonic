import { randomInt } from 'node:crypto';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { confirmEmail, registerFreshUser } from '../support/fresh-user.js';
import { expectSignedIn, submitPasswordLogin } from '../support/login.js';
import { t } from '../support/messages.js';
import { grantPlatformAdmin, nextTotp } from '../support/platform-admin.js';
import { currentTotp } from '../support/totp.js';
import { enableTotpThroughSettings } from '../support/two-factor.js';

// Both accounts are throwaway ones of this run: no seed user is a platform admin.
test.use({ storageState: { cookies: [], origins: [] } });

// An applied setting (one nothing reads has no editor), harmless to the other tests: any value in
// its range keeps the confirmation letters working. It is global to the stand, so the test puts the
// default back.
const KEY = 'access.email_verification_ttl_hours';
const DEFAULT_VALUE = '24';

function settingRow(page: Page) {
  const row = page
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: KEY, exact: true }) });
  return {
    value: row.getByRole('spinbutton', { name: KEY, exact: true }),
    save: row.getByRole('button', { name: t('common.actions.save'), exact: true }),
  };
}

function adminNav(page: Page) {
  return page.getByRole('navigation', { name: t('admin.nav.title'), exact: true });
}

// Cleaned up in a hook, not in the test body: after a test timeout the page is already closed when
// a `finally` in the body runs.
let guestContext: BrowserContext | undefined;
let settingMayBeChanged = false;

test.afterEach(async ({ page }) => {
  const context = guestContext;
  const restore = settingMayBeChanged;
  guestContext = undefined;
  settingMayBeChanged = false;
  try {
    if (restore) await restoreDefault(page);
  } finally {
    await context?.close();
  }
});

async function restoreDefault(page: Page) {
  await page.goto('/admin/settings');
  const setting = settingRow(page);
  // Wait for the registry before reading the state of the row.
  await expect(setting.value).toBeVisible();
  // Not dirty, so no Save button, when the change never reached the api.
  await setting.value.fill(DEFAULT_VALUE);
  if (await setting.save.isVisible()) {
    await setting.save.click();
    await expect(setting.save).toBeHidden();
  }
}

test('keeps the platform admin closed without Admin Mode and journals a setting change', async ({
  page,
  request,
  browser,
  baseURL,
}) => {
  // Turning 2FA on spends one TOTP step, so entering Admin Mode may wait up to 30 s for the next.
  test.slow();

  await test.step('an ordinary user gets the not-found page', async () => {
    const user = await registerFreshUser(request, 'usr');
    await confirmEmail(request, user.email);
    guestContext = await browser.newContext({ baseURL, locale: 'en-US' });
    const guest = await guestContext.newPage();
    await guest.goto('/login');
    await submitPasswordLogin(guest, user);
    await expectSignedIn(guest, user.name);

    await guest.goto('/admin');
    await expect(guest.getByRole('heading', { name: '404', level: 1 })).toBeVisible();
    await expect(guest.getByLabel(t('admin.mode.code'), { exact: true })).toBeHidden();
    await expect(adminNav(guest)).toBeHidden();
  });

  // The admin: a confirmed account with 2FA and no workspace, as the grant requires.
  const admin = await registerFreshUser(request, 'adm');
  await confirmEmail(request, admin.email);
  await page.goto('/login');
  await submitPasswordLogin(page, admin);
  await expectSignedIn(page, admin.name);
  const { secret } = await enableTotpThroughSettings(page, admin);
  // Not older than the code the setup spent.
  const spentCode = currentTotp(secret);
  const adminId = grantPlatformAdmin(admin.email);

  await test.step('the admin gets in only after a fresh code', async () => {
    await page.goto('/admin');
    await expect(
      page.getByRole('heading', { name: t('admin.mode.title'), level: 1 }),
    ).toBeVisible();
    await expect(adminNav(page)).toBeHidden();

    await page
      .getByLabel(t('admin.mode.code'), { exact: true })
      .fill(await nextTotp(secret, spentCode));
    await page.getByRole('button', { name: t('admin.mode.submit'), exact: true }).click();
    await expect(adminNav(page)).toBeVisible();
  });

  // Above the default and within the setting's range (1 to 168 hours).
  const marker = String(randomInt(25, 169));
  await test.step('the admin changes a setting', async () => {
    await page.goto('/admin/settings');
    const setting = settingRow(page);
    await setting.value.fill(marker);
    settingMayBeChanged = true;
    await setting.save.click();
    // The row starts over from the saved value: nothing is left to save.
    await expect(setting.save).toBeHidden();

    await page.reload();
    await expect(setting.value).toHaveValue(marker);
  });

  await test.step('the journal shows the change and who made it', async () => {
    await page.goto('/admin/journal');
    // Newest first, and no other test changes this key: the first record is this change.
    const record = page
      .getByRole('rowgroup')
      .filter({ hasText: `setting:${KEY}` })
      .first();
    await expect(record).toContainText('settings.update');
    await expect(record).toContainText(adminId.slice(0, 8));
    await record
      .getByRole('button', { name: t('admin.journal.details.expand'), exact: true })
      .click();
    // With its field name: a bare number could match a date or the browser's version.
    await expect(record).toContainText(`"value": ${marker}`);
  });
});

import { expect, test, type Browser, type Page } from '@playwright/test';
import { expectSignedIn, submitPasswordLogin } from '../support/login.js';
import {
  twoFactorRecoveryCancelLinkOf,
  twoFactorRecoveryCompletionTextOf,
} from '../support/mailpit.js';
import { t } from '../support/messages.js';
import {
  completePendingRecoveryNow,
  confirmEmail,
  enableTotpThroughSettings,
  registerFreshUser,
} from '../support/two-factor.js';

test.use({ storageState: { cookies: [], origins: [] } });

function baseUrl(): string {
  return process.env.E2E_BASE_URL ?? `http://127.0.0.1:${process.env.E2E_WEB_PORT ?? '3100'}`;
}

async function guestPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ baseURL: baseUrl(), locale: 'en-US' });
  return context.newPage();
}

async function requestRecovery(page: Page): Promise<void> {
  await page
    .getByRole('button', { name: t('auth.login.twoFactor.recovery.link'), exact: true })
    .click();
  await page
    .getByRole('button', { name: t('auth.login.twoFactor.recovery.submit'), exact: true })
    .click();
  await expect(
    page.getByText(t('auth.login.twoFactor.recovery.sentTitle'), { exact: true }),
  ).toBeVisible();
}

test('cancels a recovery link, then completes delayed recovery through the worker', async ({
  page,
  request,
  browser,
}) => {
  const user = await registerFreshUser(request);
  await confirmEmail(page, user.email);

  await page.goto('/login');
  await submitPasswordLogin(page, user);
  await expectSignedIn(page, user.name);
  const { recoveryCodes } = await enableTotpThroughSettings(page, user);

  const firstPage = await guestPage(browser);
  await firstPage.goto('/login');
  await submitPasswordLogin(firstPage, user);
  await expect(firstPage.getByLabel(t('auth.login.twoFactor.code'), { exact: true })).toBeVisible();
  await requestRecovery(firstPage);

  await firstPage.goto(await twoFactorRecoveryCancelLinkOf(user.email));
  await expect(
    firstPage.getByRole('heading', { name: t('auth.twoFactorRecoveryCancel.title'), level: 1 }),
  ).toBeVisible();
  await firstPage
    .getByRole('button', { name: t('auth.twoFactorRecoveryCancel.submit'), exact: true })
    .click();
  await expect(
    firstPage.getByRole('heading', {
      name: t('auth.twoFactorRecoveryCancel.cancelledTitle'),
      level: 1,
    }),
  ).toBeVisible();

  await firstPage.goto('/login');
  await submitPasswordLogin(firstPage, user);
  await firstPage
    .getByLabel(t('auth.login.twoFactor.code'), { exact: true })
    .fill(recoveryCodes[0]!);
  await firstPage
    .getByRole('button', { name: t('auth.login.twoFactor.submit'), exact: true })
    .click();
  await expectSignedIn(firstPage, user.name);
  await firstPage.context().close();

  const secondPage = await guestPage(browser);
  await secondPage.goto('/login');
  await submitPasswordLogin(secondPage, user);
  await expect(
    secondPage.getByLabel(t('auth.login.twoFactor.code'), { exact: true }),
  ).toBeVisible();
  await requestRecovery(secondPage);
  completePendingRecoveryNow(user.email);

  await twoFactorRecoveryCompletionTextOf(user.email);

  await page.reload();
  await expect(page).toHaveURL(/\/login(?:\?|$)/);

  await secondPage.goto('/login');
  await submitPasswordLogin(secondPage, user);
  await expectSignedIn(secondPage, user.name);
  await secondPage.context().close();
});

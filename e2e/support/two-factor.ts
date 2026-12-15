import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { verificationLinkOf } from './mailpit.js';
import { t } from './messages.js';
import { resetVerificationLetterQuota } from './rate-limits.js';
import { currentTotp } from './totp.js';

export async function registerFreshUser(request: APIRequestContext) {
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

export async function confirmEmail(page: Page, email: string): Promise<void> {
  await page.goto(await verificationLinkOf(email));
  await page.getByRole('button', { name: t('auth.verifyEmail.link.submit'), exact: true }).click();
  await expect(
    page.getByRole('heading', { name: t('auth.verifyEmail.link.confirmedTitle'), level: 1 }),
  ).toBeVisible();
}

export async function enableTotpThroughSettings(
  page: Page,
  user: { password: string },
): Promise<{ secret: string; recoveryCodes: string[] }> {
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
  if (secret === null) throw new Error('The manual TOTP secret did not render');
  await page
    .getByRole('button', { name: t('account.security.wizard.continue'), exact: true })
    .click();
  await page
    .getByLabel(t('account.security.setup.code'), { exact: true })
    .fill(currentTotp(secret));
  await page.getByRole('button', { name: t('account.security.setup.submit'), exact: true }).click();

  await expect(
    page.getByRole('dialog', { name: t('account.security.wizard.recoveryTitle') }),
  ).toBeVisible();
  const recoveryCodes = (await page.locator('ol li').allTextContents())
    .map((code) => code.trim())
    .filter((code) => /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code));
  expect(recoveryCodes).toHaveLength(10);
  const firstRecoveryCode = recoveryCodes[0];
  if (firstRecoveryCode === undefined) throw new Error('The recovery codes did not render');
  await page
    .getByRole('button', { name: t('account.security.recovery.saved'), exact: true })
    .click();
  await expect(page.getByText(firstRecoveryCode, { exact: true })).toBeHidden();
  return { secret, recoveryCodes };
}

const PROMOTE_RECOVERY_TIMEOUT_MS = 120_000;

/**
 * Moves the user's pending recovery deadline into the past and promotes its delayed worker job so
 * e2e tests trigger real worker completion explicitly instead of relying on a short delay timer.
 */
export function completePendingRecoveryNow(email: string): void {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const pnpmExec = process.env.npm_execpath ?? '';
  const args = [
    '--filter',
    '@app/api',
    'exec',
    'tsx',
    'prisma/promote-two-factor-recovery.ts',
    email,
  ];
  if (/(?:^|[\\/])pnpm(?:\.exe|\.c?js)?$/iu.test(pnpmExec) && /\.c?js$/iu.test(pnpmExec)) {
    execFileSync(process.execPath, [pnpmExec, ...args], {
      cwd: root,
      env: process.env,
      stdio: 'inherit',
      timeout: PROMOTE_RECOVERY_TIMEOUT_MS,
    });
    return;
  }
  execFileSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', args, {
    cwd: root,
    env: process.env,
    stdio: 'inherit',
    timeout: PROMOTE_RECOVERY_TIMEOUT_MS,
  });
}

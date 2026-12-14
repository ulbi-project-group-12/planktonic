import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { submitPasswordLogin } from '../support/login.js';
import { verificationLinkOf } from '../support/mailpit.js';
import { t } from '../support/messages.js';

const DEVICES_PATH = '/settings/devices';

test.use({ storageState: { cookies: [], origins: [] } });

function uniqueUser(prefix: string) {
  const id = randomUUID().replaceAll('-', '').slice(0, 11);
  return {
    name: `${prefix}${id}`,
    email: `e2e-${prefix.toLowerCase()}-${id}@users.invalid`,
    password: `e2e-passphrase-${id}`,
  };
}

/**
 * Confirms the address from the registration letter (UL-158), so the password login that follows
 * passes the session gate; the confirmation flow itself is covered by auth-flow.spec.ts.
 */
async function confirmRegistration(page: Page, email: string): Promise<void> {
  await page.goto(await verificationLinkOf(email));
  await page.getByRole('button', { name: t('auth.verifyEmail.link.submit'), exact: true }).click();
  await expect(
    page.getByRole('heading', { name: t('auth.verifyEmail.link.confirmedTitle'), level: 1 }),
  ).toBeVisible();
  await page.goto('/login');
}

test('revoking a session immediately invalidates the other browser and prevents revoking foreign sessions', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const victim = uniqueUser('Vic');
  const stranger = uniqueUser('Str');

  const contextA = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  const contextB = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0',
  });
  const strangerContext = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });

  try {
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();
    const strangerPage = await strangerContext.newPage();

    await pageA.goto('/register');
    await pageA.getByLabel(t('auth.register.form.name'), { exact: true }).fill(victim.name);
    await pageA.getByLabel(t('auth.fields.email'), { exact: true }).fill(victim.email);
    await pageA.getByLabel(t('auth.fields.password'), { exact: true }).fill(victim.password);
    await pageA
      .getByLabel(t('auth.register.form.confirmPassword'), { exact: true })
      .fill(victim.password);
    await pageA
      .getByRole('checkbox', {
        name: `${t('auth.register.form.termsPrefix')} ${t('auth.register.form.termsLink')}`,
      })
      .click();
    await pageA.getByRole('button', { name: t('auth.register.form.submit') }).click();
    await expect(pageA).toHaveURL(/\/login/);
    await confirmRegistration(pageA, victim.email);
    await submitPasswordLogin(pageA, victim);
    await expect(pageA).toHaveURL(/\/workspaces\/create/);

    await pageB.goto('/login');
    await submitPasswordLogin(pageB, victim);
    await expect(pageB).toHaveURL(/\/workspaces\/create/);

    await pageA.goto(DEVICES_PATH);
    await expect(
      pageA.getByRole('heading', { name: t('account.devices.title'), level: 1 }),
    ).toBeVisible();
    await expect(pageA.getByText(t('account.devices.sessions.current'))).toBeVisible();

    const revokeButtons = pageA.getByRole('table').getByRole('button', {
      name: new RegExp(`^${t('account.devices.sessions.revoke')}`),
    });
    await expect(revokeButtons).toHaveCount(1);

    await strangerPage.goto('/register');
    await strangerPage
      .getByLabel(t('auth.register.form.name'), { exact: true })
      .fill(stranger.name);
    await strangerPage.getByLabel(t('auth.fields.email'), { exact: true }).fill(stranger.email);
    await strangerPage
      .getByLabel(t('auth.fields.password'), { exact: true })
      .fill(stranger.password);
    await strangerPage
      .getByLabel(t('auth.register.form.confirmPassword'), { exact: true })
      .fill(stranger.password);
    await strangerPage
      .getByRole('checkbox', {
        name: `${t('auth.register.form.termsPrefix')} ${t('auth.register.form.termsLink')}`,
      })
      .click();
    await strangerPage.getByRole('button', { name: t('auth.register.form.submit') }).click();
    await expect(strangerPage).toHaveURL(/\/login/);
    await confirmRegistration(strangerPage, stranger.email);
    await submitPasswordLogin(strangerPage, stranger);
    await expect(strangerPage).toHaveURL(/\/workspaces\/create/);

    await strangerPage.goto(DEVICES_PATH);
    await expect(
      strangerPage.getByRole('table').getByRole('button', {
        name: new RegExp(`^${t('account.devices.sessions.revoke')}`),
      }),
    ).toHaveCount(0);

    await revokeButtons.first().click();
    await pageA
      .getByRole('dialog')
      .getByRole('button', { name: t('account.devices.sessions.confirm.submit'), exact: true })
      .click();
    await expect(revokeButtons).toHaveCount(0);

    const api401Promise = pageB.waitForResponse(
      (res) => res.url().includes('/api/auth/') && res.status() === 401,
    );
    await pageB.reload();
    await api401Promise;
    await expect(pageB).toHaveURL(/\/login/);
  } finally {
    await Promise.allSettled([contextA.close(), contextB.close(), strangerContext.close()]);
  }
});

import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { confirmEmail, enableTwoFactor, registerFreshUser } from '../support/fresh-user.js';
import { submitPasswordLogin } from '../support/login.js';
import { t } from '../support/messages.js';
import { grantPlatformAdmin } from '../support/platform-admin.js';
import { resetCreateQuota, resetVerificationLetterQuota } from '../support/rate-limits.js';
import { seedUsers } from '../support/seed-users.js';

// UL-962. The guest starts signed out.
test.use({ storageState: { cookies: [], origins: [] } });

const SETTING = '/api/admin/settings/access.registration_mode';
// The web server keeps the mode for 15 s, and a replica may need 30 s to read a missed change.
const MODE_TIMEOUT_MS = 50_000;

async function signIn(request: APIRequestContext, user: { email: string; password: string }) {
  const login = await request.post('/api/auth/login', { data: user });
  expect(login.status(), await login.text()).toBe(200);
  return (await login.json()) as { accessToken: string };
}

/** The headers of a platform admin of this run, in Admin Mode. */
async function openAdmin(request: APIRequestContext) {
  const admin = await registerFreshUser(request, 'reg');
  await confirmEmail(request, admin.email);
  // Enabling 2FA keeps the session it was done in, but that one is not returned: a second sign-in
  // would need a code, so the admin signs in first.
  const { accessToken } = await signIn(request, { email: admin.email, password: admin.password });
  const recoveryCode = await enableTwoFactor(request, admin);
  grantPlatformAdmin(admin.email);
  const headers = { authorization: `Bearer ${accessToken}` };
  const mode = await request.post('/api/admin/mode', { headers, data: { code: recoveryCode } });
  expect(mode.status(), await mode.text()).toBe(200);
  return headers;
}

// The mode is global to the stand, and the other tests register accounts: the hook puts it back also
// after a test timeout, and waits until the registration page offers the form again.
let admin: Record<string, string> | undefined;

test.afterEach(async ({ request }) => {
  if (!admin) return;
  test.setTimeout(test.info().timeout + MODE_TIMEOUT_MS);
  const headers = admin;
  admin = undefined;
  const restored = await request.put(SETTING, { headers, data: { value: 'open' } });
  expect(restored.status(), await restored.text()).toBe(200);
  await expect
    .poll(async () => (await request.get('/register')).text(), { timeout: MODE_TIMEOUT_MS })
    .toContain(t('auth.register.form.submit'));
});

test('by invitation only: the link lets a guest register and join, without it there is a note', async ({
  page,
  request,
}) => {
  test.slow();
  const id = randomUUID().replaceAll('-', '').slice(0, 12);
  const slug = `reg-${id}`;
  const guest = {
    name: `Reg${id}`,
    email: `e2e-reg-${id}@users.invalid`,
    password: `e2e-passphrase-${id}`,
  };

  const owner = await signIn(request, seedUsers.owner);
  const ownerHeaders = { authorization: `Bearer ${owner.accessToken}` };
  await resetCreateQuota();
  const workspace = await request.post('/api/workspaces', {
    headers: ownerHeaders,
    data: { name: `Invite ${slug}`, slug },
  });
  expect(workspace.status(), await workspace.text()).toBe(201);
  const invite = await request.post(`/api/workspaces/${slug}/invites`, {
    headers: ownerHeaders,
    data: { role: 'MEMBER' },
  });
  expect(invite.status()).toBe(201);
  const { token } = (await invite.json()) as { token: string };

  const headers = await openAdmin(request);
  await resetVerificationLetterQuota();
  admin = headers;
  const saved = await request.put(SETTING, { headers, data: { value: 'invite_only' } });
  expect(saved.status(), await saved.text()).toBe(200);
  // `request` shares the browser's cookies, and the sign-ins above left one.
  await page.context().clearCookies();

  await test.step('without an invitation there is a note instead of the form', async () => {
    const note = page.getByText(t('auth.register.inviteOnly.title'), { exact: true });
    await expect(async () => {
      await page.goto('/register');
      await expect(note).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: MODE_TIMEOUT_MS });
    await expect(page.getByRole('textbox')).toHaveCount(0);
  });

  await test.step('the link leads through the sign-in to the form', async () => {
    await page.goto(`/invite#${token}`);
    await expect(page).toHaveURL(/\/login\?next=%2Finvite$/);
    await page.getByRole('link', { name: t('auth.login.register'), exact: true }).click();
    await expect(page).toHaveURL(/\/register\?next=%2Finvite$/);
    await expect(page.getByRole('button', { name: t('auth.register.form.submit') })).toBeVisible();
  });

  await test.step('GitHub gets the invitation in a cookie, not in the address', async () => {
    const start = page.waitForRequest(/\/api\/auth\/github(?:\?|$)/);
    await page.getByRole('link', { name: t('auth.register.github'), exact: true }).click();
    const sent = await start;
    expect(sent.url()).not.toContain(token);
    expect((await sent.allHeaders()).cookie).toContain(`registration_invite=${token}`);
    // GitHub is not set up on the stand: the flow ends on its landing page.
    await expect(page).toHaveURL(/\/login\/github/);
  });

  await test.step('the guest registers, confirms the address and joins', async () => {
    await page.goto('/register?next=%2Finvite');
    await page.getByLabel(t('auth.register.form.name'), { exact: true }).fill(guest.name);
    await page.getByLabel(t('auth.fields.email'), { exact: true }).fill(guest.email);
    await page.getByLabel(t('auth.fields.password'), { exact: true }).fill(guest.password);
    await page
      .getByLabel(t('auth.register.form.confirmPassword'), { exact: true })
      .fill(guest.password);
    await page
      .getByRole('checkbox', {
        name: `${t('auth.register.form.termsPrefix')} ${t('auth.register.form.termsLink')}`,
      })
      .click();
    await page.getByRole('button', { name: t('auth.register.form.submit') }).click();
    await expect(page).toHaveURL(/\/login\?next=%2Finvite$/);

    await confirmEmail(request, guest.email);
    await submitPasswordLogin(page, guest);
    await expect(page).toHaveURL(/\/invite$/);
    await expect(page.getByText(`Invite ${slug}`)).toBeVisible();
    await page.getByRole('button', { name: t('invite.join'), exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/workspaces/${slug}$`));
  });
});

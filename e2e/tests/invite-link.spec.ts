import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { submitPasswordLogin } from '../support/login.js';
import { verificationLinkOf } from '../support/mailpit.js';
import { t } from '../support/messages.js';
import { resetCreateQuota, resetVerificationLetterQuota } from '../support/rate-limits.js';
import { seedUsers } from '../support/seed-users.js';

// UL-477: the invite token is the right to join a workspace, so it must never appear in the path
// or query of a request (proxies write both to their access logs). The guest starts signed out.
test.use({ storageState: { cookies: [], origins: [] } });

async function bearer(request: APIRequestContext, user: { email: string; password: string }) {
  const login = await request.post('/api/auth/login', { data: user });
  expect(login.status()).toBe(200);
  const { accessToken } = (await login.json()) as { accessToken: string };
  return { Authorization: `Bearer ${accessToken}` };
}

/** A confirmed account outside every workspace, so the invitation really joins it. */
async function registerGuest(request: APIRequestContext) {
  const id = randomUUID().replaceAll('-', '').slice(0, 12);
  const guest = {
    name: `Inv${id}`,
    email: `e2e-inv-${id}@users.invalid`,
    password: `e2e-passphrase-${id}`,
  };
  await resetVerificationLetterQuota();
  const registered = await request.post('/api/auth/register', {
    data: { ...guest, confirmPassword: guest.password },
  });
  expect(registered.status()).toBe(201);
  const token = new URL(await verificationLinkOf(guest.email)).hash.slice(1);
  expect((await request.post('/api/auth/verify-email', { data: { token } })).status()).toBe(200);
  return guest;
}

test('a guest joins through an invite link without the token reaching any request URL', async ({
  page,
  request,
}) => {
  const owner = await bearer(request, seedUsers.owner);
  const slug = `inv-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await resetCreateQuota();
  const workspace = await request.post('/api/workspaces', {
    headers: owner,
    data: { name: `Invite ${slug}`, slug },
  });
  expect(workspace.status(), await workspace.text()).toBe(201);
  const created = await request.post(`/api/workspaces/${slug}/invites`, {
    headers: owner,
    data: { role: 'MEMBER' },
  });
  expect(created.status()).toBe(201);
  const { token } = (await created.json()) as { token: string };
  const guest = await registerGuest(request);

  // Every URL the browser asks for: documents, scripts, api calls, redirects.
  const requested: string[] = [];
  page.on('request', (sent) => requested.push(sent.url()));

  await page.goto(`/invite#${token}`);
  // The guest is sent to sign in with a `next` that names the page, not the invitation.
  await expect(page).toHaveURL(/\/login\?next=%2Finvite$/);
  await submitPasswordLogin(page, guest);

  await expect(page).toHaveURL(/\/invite$/);
  await expect(page.getByText(`Invite ${slug}`)).toBeVisible();
  await page.getByRole('button', { name: t('invite.join'), exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${slug}$`));

  expect(requested.length).toBeGreaterThan(0);
  const encoded = encodeURIComponent(token);
  const leaks = requested.filter((url) => {
    const { hash, href } = new URL(url);
    const sent = href.slice(0, href.length - hash.length);
    return sent.includes(token) || sent.includes(encoded);
  });
  expect(leaks).toEqual([]);
});

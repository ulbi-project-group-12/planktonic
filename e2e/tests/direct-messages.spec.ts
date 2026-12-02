import { randomUUID } from 'node:crypto';
import { loginAsSeedUser } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';

const CHANNEL_URL = new RegExp(`/workspaces/${seedWorkspace.slug}/channels/([0-9a-f-]{36})$`);

/**
 * UL-181: a member opens a DM from the workspace roster, the other participant finds it in the
 * sidebar under the sender's name and gets the message live on the shared channel page.
 */
test('opens a direct message from the members list and delivers it to the other person', async ({
  page,
  browser,
}, testInfo) => {
  const sender = seedUsers.member;
  const recipient = seedUsers.owner;

  await page.goto(`/workspaces/${seedWorkspace.slug}/members`);
  await expect(
    page.getByRole('button', { name: t('members.roster.writeTo', { name: sender.name }) }),
  ).toHaveCount(0);
  await page
    .getByRole('button', { name: t('members.roster.writeTo', { name: recipient.name }) })
    .click();
  await expect(page).toHaveURL(CHANNEL_URL);
  const channelPath = new URL(page.url()).pathname;
  await expect(page.getByRole('heading', { level: 1, name: recipient.name })).toBeVisible();
  await expect(
    page
      .getByRole('region', { name: t('layout.sidebar.directMessages') })
      .getByRole('link', { name: recipient.name }),
  ).toHaveAttribute('aria-current', 'page');

  // The other participant, in a browser of their own: the DM is listed under the sender's name.
  const other = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    locale: testInfo.project.use.locale,
    storageState: { cookies: [], origins: [] },
  });
  try {
    const otherPage = await other.newPage();
    await loginAsSeedUser(otherPage, recipient);
    await otherPage.goto(`/workspaces/${seedWorkspace.slug}`);
    await otherPage
      .getByRole('region', { name: t('layout.sidebar.directMessages') })
      .getByRole('link', { name: sender.name })
      .click();
    await expect(otherPage).toHaveURL(new RegExp(`${channelPath}$`));
    await expect(otherPage.getByRole('heading', { level: 1, name: sender.name })).toBeVisible();

    const text = `Hello in private ${randomUUID()}`;
    await page.getByLabel(t('chat.composer.label'), { exact: true }).fill(text);
    await page.getByRole('button', { name: t('chat.composer.send') }).click();
    await expect(page.getByText(text)).toBeVisible();
    // No reload: message:new reaches the recipient's open page (ADR-0006).
    await expect(otherPage.getByText(text)).toBeVisible();
  } finally {
    await other.close();
  }
});

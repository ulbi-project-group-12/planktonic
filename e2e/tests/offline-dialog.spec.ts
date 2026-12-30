import {
  chooseChannelAction,
  openSeedUserApi,
  sendMessage,
  uniqueId,
} from '../support/channel-scenario.js';
import { t } from '../support/messages.js';
import { seedUsers } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';

/**
 * UL-843: a window confirmed without a network used to hang: React Query held its request back, so
 * there was no error, Cancel was off, and the request went out by itself after the reconnect.
 */
test('says at once that a channel was not left offline, and does not leave it later', async ({
  page,
  context,
  baseURL,
}) => {
  // The saved session is the member's, so the channel is too.
  const api = await openSeedUserApi(baseURL!, seedUsers.member);
  try {
    const channel = await api.createChannel('PRIVATE');
    await page.goto(channel.path);
    const heading = page.getByRole('heading', { level: 1, name: channel.name });
    await expect(heading).toBeVisible();
    await chooseChannelAction(page, t('channel.leave.button'));
    const dialog = page.getByRole('dialog', { name: t('channel.leave.title') });

    const leaves: string[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/leave')) leaves.push(request.url());
    });
    await context.setOffline(true);
    await dialog.getByRole('button', { name: t('channel.leave.confirm') }).click();
    await expect(dialog.getByText(t('channel.leave.failed'))).toBeVisible();
    await dialog.getByRole('button', { name: t('common.actions.cancel') }).click();
    await expect(dialog).toBeHidden();

    // The attempt made offline is on the list; after the reconnect nothing may join it.
    const before = leaves.length;
    await context.setOffline(false);
    await expect.poll(() => page.evaluate<boolean>('navigator.onLine')).toBe(true);
    // A held request leaves as soon as the browser is online, so before this message.
    await sendMessage(page, `after the reconnect ${uniqueId()}`);
    expect(leaves).toHaveLength(before);
    await page.reload();
    await expect(heading).toBeVisible();
  } finally {
    await api.dispose();
  }
});

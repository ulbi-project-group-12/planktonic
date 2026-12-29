import { openOwnerApi, openOwnerBrowser } from '../support/channel-scenario.js';
import { t } from '../support/messages.js';
import { expect, test } from '../support/test.js';

/**
 * UL-843: a window confirmed without a network used to hang: React Query held its request back, so
 * there was no error, Cancel was off, and the request went out by itself after the reconnect.
 */
test('says at once that a channel was not left offline, closes, and does not leave it later', async ({
  browser,
  baseURL,
}, testInfo) => {
  const api = await openOwnerApi(baseURL!);
  const { context, page } = await openOwnerBrowser(browser, testInfo);
  try {
    const channel = await api.createChannel('PRIVATE');
    await page.goto(channel.path);
    const heading = page.getByRole('heading', { level: 1, name: channel.name });
    await expect(heading).toBeVisible();
    await page.getByRole('button', { name: t('channel.leave.button') }).click();
    const dialog = page.getByRole('dialog', { name: t('channel.leave.title') });

    const requests: string[] = [];
    page.on('request', (request) => {
      if (request.method() !== 'GET') requests.push(new URL(request.url()).pathname);
    });
    const leaves = () => requests.filter((path) => path.endsWith('/leave'));
    await context.setOffline(true);
    await dialog.getByRole('button', { name: t('channel.leave.confirm') }).click();
    await expect(dialog.getByText(t('channel.leave.failed'))).toBeVisible();
    await dialog.getByRole('button', { name: t('common.actions.cancel') }).click();
    await expect(dialog).toBeHidden();

    // The attempt made offline may be on the list; after the reconnect nothing may join it.
    const before = leaves().length;
    const online = page.evaluate(
      "new Promise((resolve) => addEventListener('online', () => setTimeout(resolve, 500), { once: true }))",
    );
    // The listener is there once a later evaluation has answered.
    await page.evaluate('0');
    await context.setOffline(false);
    await online;
    expect(leaves()).toHaveLength(before);
    await page.reload();
    await expect(heading).toBeVisible();
  } finally {
    await context.close();
    await api.dispose();
  }
});

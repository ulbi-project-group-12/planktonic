import { expect, type Page, test } from '@playwright/test';
import { messageRow, openOwnerApi, uniqueId } from '../support/channel-scenario.js';
import { loginAsSeedUser } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers } from '../support/seed-users.js';

/**
 * UL-940: a refresh of the session that fails for a moment is not a refusal. The open pages and the
 * typed text stay, and the tabs, which share one refresh cookie, all go on with the same session.
 */

const REFRESH_PATH = '/api/auth/refresh';

// The session is refreshed under the test's own rules, so it leaves the saved one alone.
test.use({ storageState: { cookies: [], origins: [] } });

test('two tabs keep their page and typed text while the session cannot be refreshed', async ({
  page,
  context,
  baseURL,
}) => {
  const failed = `failed ${uniqueId()}`;
  const typed = `typed ${uniqueId()}`;
  const retryName = t('common.actions.retry');
  const composerOf = (tab: Page) => tab.getByLabel(t('chat.composer.label'), { exact: true });
  const sendOf = (tab: Page) => tab.getByRole('button', { name: t('chat.composer.send') });
  const api = await openOwnerApi(baseURL!);
  try {
    const channel = await api.createChannel('PUBLIC');
    const messagesPath = `/api/channels/${channel.id}/messages`;
    await loginAsSeedUser(page, seedUsers.member);
    const neighbour = await context.newPage();
    const tabs = [page, neighbour];
    for (const tab of tabs) {
      await tab.goto(channel.path);
      await expect(composerOf(tab)).toBeEditable();
    }
    /** The texts the api stored, one entry per answer. */
    const stored: string[] = [];
    context.on('response', (response) => {
      const request = response.request();
      if (request.method() !== 'POST' || response.status() !== 201) return;
      if (new URL(response.url()).pathname !== messagesPath) return;
      stored.push((request.postDataJSON() as { body: string }).body);
    });

    // The access tokens of both tabs have run out: whatever carries one is refused, to the end of
    // the test. The refresh is answered as by a proxy whose api is away.
    const expired = new Set<string>();
    let isOutage = true;
    await context.route('**/api/**', async (route) => {
      const { authorization } = route.request().headers();
      const { pathname } = new URL(route.request().url());
      if (authorization === undefined || pathname === REFRESH_PATH) return route.fallback();
      if (isOutage) expired.add(authorization);
      if (!expired.has(authorization)) return route.fallback();
      return route.fulfill({
        status: 401,
        json: { statusCode: 401, code: 'auth.unauthorized', message: 'Unauthorized' },
      });
    });
    await context.route(`**${REFRESH_PATH}`, (route) => route.fulfill({ status: 503 }));

    const outage = page.waitForResponse(
      (response) => new URL(response.url()).pathname === REFRESH_PATH && response.status() === 503,
    );
    await composerOf(page).fill(failed);
    await composerOf(neighbour).fill(typed);
    for (const tab of tabs) {
      // Coming back to a tab reads its messages again.
      const refused = tab.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === messagesPath && response.status() === 401,
      );
      await tab.evaluate("window.dispatchEvent(new Event('visibilitychange'))");
      await refused;
    }
    await outage;
    await expect(composerOf(page)).toHaveValue(failed);
    await sendOf(page).click();
    const row = messageRow(page, failed);
    await expect(row.getByRole('button', { name: retryName })).toBeVisible();
    await expect(composerOf(neighbour)).toHaveValue(typed);
    for (const tab of tabs) await expect(tab).toHaveURL(channel.path);

    // The refresh works again: after the pause each tab gets its token and reads by itself.
    const recovered = tabs.map((tab) =>
      tab.waitForResponse(
        (response) =>
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname === messagesPath &&
          response.ok(),
      ),
    );
    isOutage = false;
    await context.unroute(`**${REFRESH_PATH}`);
    await Promise.all(recovered);
    // The message is not repeated by the app, only by the person.
    await expect(row.getByRole('button', { name: retryName })).toBeVisible();
    expect(stored).toEqual([]);

    await row.getByRole('button', { name: retryName }).click();
    await expect.poll(() => stored).toEqual([failed]);
    await expect(composerOf(neighbour)).toHaveValue(typed);
    await sendOf(neighbour).click();
    await expect.poll(() => stored).toEqual([failed, typed]);
    // Each tab also shows what the other one sent.
    const expectBothMessages = async (tab: Page) => {
      for (const text of [failed, typed]) {
        await expect(messageRow(tab, text)).toHaveCount(1);
        await expect(messageRow(tab, text).getByRole('button', { name: retryName })).toHaveCount(0);
      }
    };
    for (const tab of tabs) await expectBothMessages(tab);

    // Both ask for a refresh at once. The browser's lock lets them in one after another: with the
    // same cookie sent twice the api would end the session.
    await Promise.all(tabs.map((tab) => tab.reload()));
    for (const tab of tabs) {
      await expect(composerOf(tab)).toBeEditable();
      await expect(tab).toHaveURL(channel.path);
      await expectBothMessages(tab);
    }
    expect(stored).toEqual([failed, typed]);
  } finally {
    await api.dispose();
  }
});

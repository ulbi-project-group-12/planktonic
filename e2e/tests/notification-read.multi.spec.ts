import { expect, type Page, request as playwrightRequest, test } from '@playwright/test';
import { openOwnerApi, uniqueId } from '../support/channel-scenario.js';
import { openOnDistinctInstances, type BoundBrowser } from '../support/instances.js';
import { loginAsSeedUser } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';

// UL-343 on the two-api stand (`pnpm e2e:multi`): two browsers of the same member are pinned to
// different api replicas. Reading one notification in the first browser extinguishes the already
// open row and decrements the badge in the second through `notification:read`; "Read all" zeroes
// both badges. No polling or reload is involved, so a change within the timeout came over sockets.

/** The bell's accessible name at this unread count. */
function bellName(count: number): string {
  return count === 0
    ? t('layout.notifications.trigger')
    : t('layout.notifications.triggerUnread', { count: String(count) });
}

async function memberState(baseURL: string): Promise<{ id: string; unreadCount: number }> {
  const api = await playwrightRequest.newContext({ baseURL });
  try {
    const login = await api.post('/api/auth/login', {
      data: { email: seedUsers.member.email, password: seedUsers.member.password },
    });
    expect(login.status()).toBe(200);
    const { accessToken } = (await login.json()) as { accessToken: string };
    const headers = { Authorization: `Bearer ${accessToken}` };
    const [me, count] = await Promise.all([
      api.get('/api/auth/me', { headers }),
      api.get('/api/notifications/unread-count', { headers }),
    ]);
    expect(me.status()).toBe(200);
    expect(count.status()).toBe(200);
    return {
      id: ((await me.json()) as { id: string }).id,
      unreadCount: ((await count.json()) as { unreadCount: number }).unreadCount,
    };
  } finally {
    await api.dispose();
  }
}

function bell(page: BoundBrowser['page'], count: number, includeHidden = false) {
  return page.getByRole('button', { name: bellName(count), exact: true, includeHidden });
}

/** Text from the catalog as a pattern: `#` and `.` in it mean themselves. */
function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Starts the one-second budget of a read when the api has answered it: from there on only the
 * socket event and the clients' own rereads are left, not Playwright's click.
 */
async function readDeadlineAfter(page: Page, path: RegExp, click: () => Promise<void>) {
  const answered = page.waitForResponse(
    (response) => response.request().method() === 'PATCH' && path.test(response.url()),
  );
  await click();
  expect((await answered).status()).toBe(200);
  return Date.now() + 1_000;
}

/** The part of a one-second realtime budget still left after the steps already taken. */
function remaining(deadline: number): number {
  return Math.max(1, deadline - Date.now());
}

test.describe('notification reading on two api instances', () => {
  let browsers: BoundBrowser[] = [];

  test.afterEach(async () => {
    await Promise.all(browsers.map(({ context }) => context.close()));
    browsers = [];
  });

  test('a read in one browser extinguishes row and badge in the other; read all zeroes both', async ({
    browser,
    baseURL,
    locale,
  }) => {
    test.setTimeout(120_000);
    browsers = await openOnDistinctInstances(browser, 2, { baseURL, locale });
    const [first, second] = browsers as [BoundBrowser, BoundBrowser];
    expect(first.instanceId).not.toBe(second.instanceId);
    await loginAsSeedUser(first.page, seedUsers.member);
    await loginAsSeedUser(second.page, seedUsers.member);

    const api = await openOwnerApi(baseURL!);
    try {
      const channel = await api.createChannel('PUBLIC');
      const before = await memberState(baseURL!);
      await first.page.goto(`/workspaces/${seedWorkspace.slug}`);
      await second.page.goto(`/workspaces/${seedWorkspace.slug}`);
      await expect(bell(first.page, before.unreadCount)).toBeVisible();
      await expect(bell(second.page, before.unreadCount)).toBeVisible();

      await api.send(channel.id, `read me <@${before.id}> ${uniqueId()}`);
      const unread = before.unreadCount + 1;
      await expect(bell(first.page, unread)).toBeVisible();
      await expect(bell(second.page, unread)).toBeVisible();

      // Both centers are already open when the read happens: the second one's row must fade live,
      // not because a later open reread the list.
      await bell(first.page, unread).click();
      await bell(second.page, unread).click();
      const mention = t('layout.notifications.mention.inChannel', {
        name: seedUsers.owner.name,
        channel: channel.name,
      });
      // From the start of the name: the row's read button is named by its label and the row's text.
      const rowName = new RegExp(`^${escaped(mention)}`);
      const firstRow = first.page.getByRole('menuitem', { name: rowName });
      const secondRow = second.page.getByRole('menuitem', { name: rowName });
      await expect(firstRow).toBeVisible();
      await expect(secondRow).toBeVisible();
      await expect(secondRow).toContainText(t('layout.notifications.unread'));

      // One budget for the whole cross-instance trip: three independent one-second timeouts
      // would allow the second browser almost three seconds instead of the required one.
      const readButton = first.page.getByRole('menuitem', {
        name: new RegExp(`^${escaped(`${t('layout.notifications.markRead')} ${mention}`)}`),
      });
      const readDeadline = await readDeadlineAfter(
        first.page,
        /\/api\/notifications\/[^/]+\/read$/,
        () => readButton.click(),
      );

      await expect(bell(first.page, before.unreadCount, true)).toBeVisible({
        timeout: remaining(readDeadline),
      });
      // The open menu hides the background bell from the accessibility tree, but its own aria
      // label is still the badge's state; includeHidden only lifts that overlay artifact.
      await expect(bell(second.page, before.unreadCount, true)).toBeVisible({
        timeout: remaining(readDeadline),
      });
      await expect(secondRow).not.toContainText(t('layout.notifications.unread'), {
        timeout: remaining(readDeadline),
      });
      await first.page.keyboard.press('Escape');
      await second.page.keyboard.press('Escape');
      await expect(bell(first.page, before.unreadCount)).toBeVisible();
      await expect(bell(second.page, before.unreadCount)).toBeVisible();

      // Now every remaining row goes at once, and both badges reach zero without a reload.
      await api.send(channel.id, `read all <@${before.id}> ${uniqueId()}`);
      await expect(bell(first.page, unread)).toBeVisible();
      // Without this the second browser could pass by never having shown the new notification.
      await expect(bell(second.page, unread)).toBeVisible();
      await bell(first.page, unread).click();
      const readAllDeadline = await readDeadlineAfter(
        first.page,
        /\/api\/notifications\/read-all$/,
        () => first.page.getByRole('menuitem', { name: t('layout.notifications.readAll') }).click(),
      );

      // The second center is closed here, so its badge is in the accessibility tree directly.
      await expect(bell(second.page, 0)).toBeVisible({ timeout: remaining(readAllDeadline) });
      const firstCenter = first.page.getByRole('menu', { name: t('layout.notifications.title') });
      await expect(firstCenter.getByText(t('layout.notifications.unread'))).toHaveCount(0, {
        timeout: remaining(readAllDeadline),
      });
      await first.page.keyboard.press('Escape');
      await expect(bell(first.page, 0)).toBeVisible({ timeout: remaining(readAllDeadline) });
    } finally {
      await api.dispose();
    }
  });
});

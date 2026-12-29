import { readFileSync } from 'node:fs';
import {
  type BrowserContext,
  errors,
  expect,
  type Locator,
  type Page,
  test,
} from '@playwright/test';
import {
  openOnDistinctInstances,
  pageInstanceOf,
  type BoundBrowser,
} from '../support/instances.js';
import { diag, watchFrames, watchPresence } from '../support/diag.js';
import { loginAsSeedUser } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';
import { socketConnected } from '../support/socket.js';
import {
  bodyOf,
  createChannel,
  disposeUnreadChannels,
  type UnreadChannel,
} from '../support/unread-channel.js';

/**
 * UL-252 on the two-api stand (`pnpm e2e:multi`): the member has two tabs on different api
 * replicas. The unread counter grows in both, reading in tab A clears it in tab B without a
 * reload, and closing tab A leaves the member online for the owner.
 *
 * Each "tab" is a browser context with a sign-in of its own: two pages of one context would share
 * the sticky cookie `io_srv` and sit on one replica.
 */

/** Both of the member's tabs wait here: a page without a channel feed, with the sidebar in view. */
const ELSEWHERE_PATH = `/workspaces/${seedWorkspace.slug}/my-work`;
const MEMBERS_PATH = `/workspaces/${seedWorkspace.slug}/members`;

/**
 * How long the server waits after a user's last socket closed before it says "offline". Read from
 * the contract's source (this package does not build the contracts), so the test follows the server.
 */
function offlineGraceMs(): number {
  const file = new URL('../../packages/contracts/src/presence.ts', import.meta.url);
  const match = /PRESENCE_OFFLINE_GRACE_MS = ([\d_]+);/.exec(readFileSync(file, 'utf8'));
  if (!match?.[1]) throw new Error('PRESENCE_OFFLINE_GRACE_MS is not in the contract source');
  return Number(match[1].replaceAll('_', ''));
}

/** Long enough for "offline" to reach the page: the closing of the last tab has to fit in it. */
const OFFLINE_WATCH_MS = offlineGraceMs() + 5_000;

async function openLive(page: Page, path: string): Promise<void> {
  const connected = socketConnected(page);
  await page.goto(path);
  await connected;
}

/** The channel's entry in the sidebar; its badge shows only while another page is open. */
function sidebarEntry(page: Page, channel: UnreadChannel): Locator {
  return page
    .getByRole('navigation', { name: t('channel.sidebar.label') })
    .getByRole('link', { name: channel.name });
}

/** The badge as a screen reader hears it: the exact number. */
function unreadBadge(page: Page, channel: UnreadChannel, count: number): Locator {
  const text = t('layout.sidebar.unreadCount', { count: String(count) });
  return sidebarEntry(page, channel).getByText(text, { exact: true });
}

/** Any unread badge of the channel, whatever the number. */
function anyUnreadBadge(page: Page, channel: UnreadChannel): Locator {
  // The catalog's singular and plural, with any number in place of the sample one.
  const forms = ['1', '2'].map((count) =>
    t('layout.sidebar.unreadCount', { count })
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(count, '\\d+'),
  );
  return sidebarEntry(page, channel).getByText(new RegExp(`^(?:${forms.join('|')})$`));
}

function feedMessage(page: Page, text: string): Locator {
  return page.getByRole('log', { name: t('chat.feed.label') }).getByText(text, { exact: true });
}

test.setTimeout(150_000);
test('reading in one tab clears the other on another replica, and closing it keeps the user online', async ({
  browser,
  baseURL,
  locale,
}) => {
  let tabs: BoundBrowser[] = [];
  diag('=== unread-two-tabs');
  const stop = await watchPresence();
  let ownerContext: BrowserContext | undefined;
  try {
    tabs = await openOnDistinctInstances(browser, 2, { baseURL, locale });
    const [tabA, tabB] = tabs as [BoundBrowser, BoundBrowser];
    // After the member's two: a request in between could put both of them on one replica.
    ownerContext = await browser.newContext({ baseURL, locale });
    const owner = await ownerContext.newPage();
    watchFrames(owner, 'owner');
    watchFrames(tabA.page, 'tab A');
    watchFrames(tabB.page, 'tab B');
    expect(tabA.instanceId).not.toBe(tabB.instanceId);

    const channel = await createChannel(baseURL!);
    const memberRow = owner
      .getByRole('row')
      .filter({ has: owner.getByText(seedUsers.member.name, { exact: true }) });
    const online = memberRow.getByTitle(t('ui.avatar.presence.online'), { exact: true });
    const offline = memberRow.getByTitle(t('ui.avatar.presence.offline'), { exact: true });

    await test.step('the member opens two tabs on two replicas, the owner sees them online', async () => {
      await loginAsSeedUser(tabA.page, seedUsers.member);
      await loginAsSeedUser(tabB.page, seedUsers.member);
      await loginAsSeedUser(owner, seedUsers.owner);
      for (const tab of tabs) {
        await openLive(tab.page, ELSEWHERE_PATH);
        await expect(sidebarEntry(tab.page, channel)).toBeVisible();
        await expect(anyUnreadBadge(tab.page, channel)).toHaveCount(0);
        // Signing in and loading the app did not move the tab off its replica.
        expect(await pageInstanceOf(tab.page)).toBe(tab.instanceId);
      }
      await openLive(owner, MEMBERS_PATH);
      await expect(online).toBeVisible();
    });

    await test.step('the counter grows in both tabs', async () => {
      await channel.fillTo(3);
      await expect(unreadBadge(tabA.page, channel, 3)).toBeVisible();
      await expect(unreadBadge(tabB.page, channel, 3)).toBeVisible();
    });

    await test.step('reading in tab A clears the counter in tab B without a reload', async () => {
      await sidebarEntry(tabA.page, channel).click();
      await expect(feedMessage(tabA.page, bodyOf(3))).toBeInViewport();
      // The mark goes out after the message has been on screen for a second (UL-231).
      await expect(anyUnreadBadge(tabB.page, channel)).toHaveCount(0);
      await expect(sidebarEntry(tabB.page, channel)).toBeVisible();
    });

    await test.step('closing tab A leaves the member online', async () => {
      diag('tab A closing');
      await tabA.context.close();
      // Watching from here covers the whole grace period after the close.
      // The outcome is a value, so a failure below leaves no rejected promise behind.
      const wentOffline = offline.waitFor({ state: 'visible', timeout: OFFLINE_WATCH_MS }).then(
        () => 'the member went offline after tab A closed',
        (error: unknown) => error,
      );
      await expect(online).toBeVisible();

      // Tab B is alive meanwhile, and the owner's page still gets live events.
      const reply = `Still here, ${channel.name}`;
      await sidebarEntry(tabB.page, channel).click();
      await tabB.page.getByLabel(t('chat.composer.label'), { exact: true }).fill(reply);
      await tabB.page.getByRole('button', { name: t('chat.composer.send') }).click();
      await expect(feedMessage(tabB.page, reply)).toBeVisible();
      await expect(unreadBadge(owner, channel, 1)).toBeVisible();
      await expect(online).toBeVisible();

      // "Stays online" can only be seen by giving "offline" the time to happen: real time, the one
      // wait of this test. It ends early only on a failure.
      // Only running out of time passes: "offline" never showed.
      expect(await wentOffline).toBeInstanceOf(errors.TimeoutError);
      await expect(online).toBeVisible();
    });

    await test.step('closing the last tab does take the member offline', async () => {
      // The control for the step above: this page does show "offline" when it comes, and within
      // the time watched there.
      diag('tab B closing');
      await tabB.context.close();
      const shown = await offline
        .waitFor({ state: 'visible', timeout: OFFLINE_WATCH_MS })
        .then(() => true)
        .catch(() => false);
      diag(`offline in time: ${String(shown)}`);
      if (!shown) {
        // How late it is, for the diagnosis only.
        await offline.waitFor({ state: 'visible', timeout: 35_000 }).catch(() => undefined);
        diag(`offline seen late: ${String(await offline.isVisible())}`);
      }
      expect(shown).toBe(true);
    });
  } finally {
    await stop();
    await Promise.all([...tabs.map(({ context }) => context.close()), ownerContext?.close()]);
    await disposeUnreadChannels();
  }
});

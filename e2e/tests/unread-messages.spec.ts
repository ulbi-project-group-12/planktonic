import { randomUUID } from 'node:crypto';
import { type APIRequestContext, type Page, request as playwrightRequest } from '@playwright/test';
import { newClientMsgId } from '../support/client-msg-id.js';
import { t } from '../support/messages.js';
import { resetMessageSendQuota } from '../support/rate-limits.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';

/**
 * UL-788: no message is lost by skipping it. The read mark follows only what the reader went
 * through without a gap, whatever way they jumped ahead. Each test has a public channel of its own:
 * the owner fills it through the api, the member (the saved session) reads it in the browser.
 *
 * A message counts as read after a second on screen. `page.clock` moves that second instead of
 * waiting for it, so "the mark did not move" is checked after it had every chance to.
 *
 * The tabs of one person share a browser context, so this runs on the ordinary stand; an event
 * crossing api replicas is the subject of the `*.multi.spec.ts` tests.
 */

/** The project apps/api/prisma/seed.ts creates; both seed users are its members. */
const PROJECT_KEY = 'DEV';
/** The seed's `general` channel: somewhere else to be, with the sidebar in view. */
const GENERAL_PATH = `/workspaces/${seedWorkspace.slug}/channels/00000000-0000-7000-8000-000000000001`;
/** Longer than a message has to stay on screen (MARK_READ_DELAY_MS). */
const READING_MS = 2_000;

const contexts: APIRequestContext[] = [];

test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map((context) => context.dispose()));
});

interface UnreadChannel {
  id: string;
  name: string;
  path: string;
  /** The owner sends messages up to number `last`; the numbers are the messages' seqs. */
  fillTo: (last: number) => Promise<void>;
}

function bodyOf(seq: number): string {
  return `Unread message ${String(seq)}`;
}

async function createChannel(baseURL: string): Promise<UnreadChannel> {
  const owner = await playwrightRequest.newContext({ baseURL });
  contexts.push(owner);
  const login = await owner.post('/api/auth/login', {
    data: { email: seedUsers.owner.email, password: seedUsers.owner.password },
  });
  expect(login.status()).toBe(200);
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { Authorization: `Bearer ${accessToken}` };

  const name = `unread-${randomUUID().slice(0, 8)}`;
  const created = await owner.post(
    `/api/workspaces/${seedWorkspace.slug}/projects/${PROJECT_KEY}/channels`,
    { headers, data: { type: 'PUBLIC', name, description: '' } },
  );
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };

  let sent = 0;
  return {
    id,
    name,
    path: `/workspaces/${seedWorkspace.slug}/channels/${id}`,
    fillTo: async (last) => {
      for (let inBatch = 0; sent < last; inBatch += 1) {
        // Far over the per-user send limit (UL-417: 5 per 5 s).
        if (inBatch % 5 === 0) await resetMessageSendQuota();
        sent += 1;
        const response = await owner.post(`/api/channels/${id}/messages`, {
          headers,
          data: { clientMsgId: newClientMsgId(), body: bodyOf(sent) },
        });
        expect(response.status(), await response.text()).toBe(201);
      }
    },
  };
}

/** The read marks the page sends for a channel: the furthest one, and whether all were answered. */
function watchMarks(page: Page, channelId: string) {
  let readThrough = 0;
  let inFlight = 0;
  const isMark = (request: { method: () => string; url: () => string }) =>
    request.method() === 'POST' && request.url().endsWith(`/api/channels/${channelId}/read`);
  page.on('request', (request) => {
    if (!isMark(request)) return;
    inFlight += 1;
    const { seq } = request.postDataJSON() as { seq: string };
    readThrough = Math.max(readThrough, Number(seq));
  });
  const settled = (request: { method: () => string; url: () => string }) => {
    if (isMark(request)) inFlight -= 1;
  };
  page.on('requestfinished', settled);
  page.on('requestfailed', settled);
  return { readThrough: () => readThrough, inFlight: () => inFlight };
}

function feed(page: Page) {
  return page.getByRole('log', { name: t('chat.feed.label') });
}

function message(page: Page, seq: number) {
  return feed(page).getByText(bodyOf(seq), { exact: true });
}

function unreadBar(page: Page) {
  return page.getByRole('region', { name: t('chat.feed.unreadAbove.region') });
}

/**
 * Gives message `seq` its time on screen. Call it once the unread bar shows: the feed watches its
 * rows by then, and the viewport check, an observer created later, answers after the feed's own.
 */
async function letReadingTimePass(page: Page, seq: number): Promise<void> {
  await expect(message(page, seq)).toBeInViewport();
  await page.clock.fastForward(READING_MS);
}

/** The channel's entry in the sidebar; its badge shows only while another page is open. */
function sidebarEntry(page: Page, channel: UnreadChannel) {
  return page
    .getByRole('navigation', { name: t('channel.sidebar.label') })
    .getByRole('link', { name: channel.name });
}

/** The badge as a screen reader hears it: the exact number, not "99+". */
function unreadBadge(page: Page, channel: UnreadChannel, count: number) {
  return sidebarEntry(page, channel).getByText(`${String(count)} unread messages`, { exact: true });
}

test('messages skipped by a jump to the latest stay unread until the reader goes back to them', async ({
  page,
  baseURL,
}) => {
  const total = 80;
  const channel = await createChannel(baseURL!);
  await channel.fillTo(total);
  const marks = watchMarks(page, channel.id);
  const jumpToLatest = async () => {
    await page.getByRole('button', { name: t('chat.feed.backToLatest') }).click();
    await expect(unreadBar(page)).toBeVisible();
    await letReadingTimePass(page, total);
    await expect(unreadBar(page)).toBeVisible();
    await expect.poll(marks.inFlight).toBe(0);
    // Only the messages on the first screen may have been read, never the ones at the end.
    expect(marks.readThrough()).toBeLessThan(total / 2);
  };

  await page.clock.install();
  await page.goto(channel.path);
  // More unread than one page of the feed holds: the channel opens at the first unread message.
  await expect(message(page, 1)).toBeInViewport();
  await jumpToLatest();

  // Another page shows the badge, read from the server.
  await page.goto(GENERAL_PATH);
  await expect(unreadBadge(page, channel, total - marks.readThrough())).toBeVisible();

  // Back in the channel after that reload, the skipped messages are still where they were.
  await sidebarEntry(page, channel).click();
  await expect(message(page, marks.readThrough() + 1)).toBeInViewport();
  await jumpToLatest();

  const firstUnread = marks.readThrough() + 1;
  await unreadBar(page)
    .getByRole('button', { name: t('chat.feed.unreadAbove.go') })
    .click();
  await expect(message(page, firstUnread)).toBeInViewport();
  await expect(unreadBar(page)).toBeHidden();
  // From here reading counts again.
  await page.clock.fastForward(READING_MS);
  await expect.poll(marks.readThrough).toBeGreaterThanOrEqual(firstUnread);
});

test('marking all read in one tab clears the bar and the badge in the other tabs', async ({
  page,
  context,
  baseURL,
}) => {
  const channel = await createChannel(baseURL!);
  await channel.fillTo(30);

  // One page of the feed holds them all: the channel opens at its end, with the rest above.
  await page.goto(channel.path);
  await expect(unreadBar(page)).toBeVisible();
  const sameChannel = await context.newPage();
  await sameChannel.goto(channel.path);
  await expect(unreadBar(sameChannel)).toBeVisible();
  const elsewhere = await context.newPage();
  await elsewhere.goto(GENERAL_PATH);
  await expect(unreadBadge(elsewhere, channel, 30)).toBeVisible();

  // A message that arrives live proves that both other tabs listen before the mark is made.
  await channel.fillTo(31);
  await expect(message(sameChannel, 31)).toBeInViewport();
  await expect(unreadBadge(elsewhere, channel, 31)).toBeVisible();

  await unreadBar(page)
    .getByRole('button', { name: t('chat.feed.unreadAbove.markAll') })
    .click();
  await expect(unreadBar(page)).toBeHidden();
  await expect(unreadBar(sameChannel)).toBeHidden();
  await expect(sidebarEntry(elsewhere, channel)).toBeVisible();
  await expect(sidebarEntry(elsewhere, channel).getByText(/unread message/)).toHaveCount(0);
});

/**
 * Playwright keeps every page visible and focused, so a tab cannot really be put in the background.
 * The page is told it is hidden instead, the way the app learns it; the layout, the live events and
 * the server are real.
 */
async function setHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate(
    hidden
      ? "Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })"
      : 'delete document.visibilityState',
  );
  await page.evaluate(
    "void document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))",
  );
}

test('messages that arrive while the tab is away and never reach the screen stay unread', async ({
  page,
  baseURL,
}) => {
  const total = 31;
  const channel = await createChannel(baseURL!);
  await channel.fillTo(1);
  const marks = watchMarks(page, channel.id);

  await page.clock.install();
  await page.goto(channel.path);
  await expect(message(page, 1)).toBeInViewport();
  await page.clock.fastForward(READING_MS);
  await expect.poll(marks.readThrough).toBe(1);

  await setHidden(page, true);
  await channel.fillTo(total);
  // The feed follows its end, as for any reader who was there.
  await expect(message(page, total)).toBeInViewport();
  await setHidden(page, false);
  await expect(unreadBar(page)).toBeVisible();
  await letReadingTimePass(page, total);
  await expect(unreadBar(page)).toBeVisible();

  await page.goto(GENERAL_PATH);
  await expect(unreadBadge(page, channel, total - 1)).toBeVisible();
  expect(marks.readThrough()).toBe(1);
});

/** How far the feed is from its end once it has stood still for longer than it corrects itself. */
function settledGap(page: Page): Promise<number> {
  return feed(page).evaluate(
    (list: { scrollHeight: number; scrollTop: number; clientHeight: number }) =>
      new Promise<number>((done) => {
        let top = list.scrollTop;
        let since = performance.now();
        const look = () => {
          if (list.scrollTop !== top) {
            top = list.scrollTop;
            since = performance.now();
          }
          if (performance.now() - since < 500) setTimeout(look, 16);
          else done(list.scrollHeight - list.scrollTop - list.clientHeight);
        };
        look();
      }),
  );
}

test('a reader at the end of a channel longer than one page sees each message that arrives', async ({
  page,
  baseURL,
}) => {
  // Over one page (50): the feed drops its oldest row for each new one, so the content keeps its
  // height while every row moves up. Two scrolls used to undo each other there.
  const total = 60;
  const channel = await createChannel(baseURL!);
  await channel.fillTo(total);
  await page.goto(channel.path);
  await expect(message(page, 1)).toBeInViewport();
  await page.getByRole('button', { name: t('chat.feed.backToLatest') }).click();
  await unreadBar(page)
    .getByRole('button', { name: t('chat.feed.unreadAbove.markAll') })
    .click();
  await expect(unreadBar(page)).toBeHidden();
  // With nothing unread the channel opens at its end.
  await page.reload();
  await expect(message(page, total)).toBeInViewport({ ratio: 1 });
  expect(await settledGap(page)).toBeLessThanOrEqual(1);

  for (const seq of [total + 1, total + 2, total + 3]) {
    await channel.fillTo(seq);
    await expect(message(page, seq)).toBeInViewport({ ratio: 1 });
    expect(await settledGap(page)).toBeLessThanOrEqual(1);
    await expect(page.getByRole('button', { name: /^\d+ new messages?$/ })).toBeHidden();
  }
});

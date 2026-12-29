import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { t } from '../support/messages.js';
import { seedWorkspace } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';
import { settledGap } from '../support/unread-channel.js';

const CHANNEL_ID = '00000000-0000-7000-8000-000000000001';

/** `count` foreign messages one minute apart, in the fixed scroll-test channel. */
function scrollTestMessages(count: number, authorId: string) {
  return Array.from({ length: count }, (_, index) => ({
    id: randomUUID(),
    channelId: CHANNEL_ID,
    authorId,
    clientMsgId: randomUUID(),
    seq: String(index + 1),
    body: `Scroll test message ${String(index + 1)}`,
    createdAt: new Date(1_750_000_000_000 + index * 60_000).toISOString(),
    editedAt: null,
    version: 1,
    deletedAt: null,
    deletedByModerator: false,
  }));
}

/**
 * Answers the channel's message list with the first `published()` of `messages`: the test moves
 * the boundary and the next refetch brings the rest, like a burst over the socket would.
 */
async function serveMessages(
  page: Page,
  messages: ReturnType<typeof scrollTestMessages>,
  published: () => number,
) {
  await page.route(`**/api/channels/${CHANNEL_ID}/messages*`, async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback();
      return;
    }
    const params = new URL(route.request().url()).searchParams;
    const afterSeq = Number(params.get('afterSeq') ?? '0');
    await route.fulfill({
      json: {
        messages: messages
          .slice(0, published())
          .filter((message) => Number(message.seq) > afterSeq),
        hasMore: false,
      },
    });
  });
}

/** Asks the feed to sync: the same hook a tab coming back to the foreground uses. */
async function syncFeed(page: Page) {
  await page.evaluate("window.dispatchEvent(new Event('visibilitychange'))");
}

test('preserves reading position, follows at the end and follows an optimistic send', async ({
  page,
}) => {
  const authorId = randomUUID();
  const messages = Array.from({ length: 42 }, (_, index) => ({
    id: randomUUID(),
    channelId: CHANNEL_ID,
    authorId,
    clientMsgId: randomUUID(),
    seq: String(index + 1),
    body: `Scroll test message ${String(index + 1)}`,
    createdAt: new Date(1_750_000_000_000 + index * 60_000).toISOString(),
    editedAt: null,
    version: 1,
    deletedAt: null,
    deletedByModerator: false,
  }));
  let published = 40;
  await page.route(`**/api/channels/${CHANNEL_ID}/messages*`, async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const afterSeq = Number(params.get('afterSeq') ?? '0');
    await route.fulfill({
      json: {
        messages: messages.slice(0, published).filter((message) => Number(message.seq) > afterSeq),
        hasMore: false,
      },
    });
  });

  await page.goto(`/workspaces/${seedWorkspace.slug}/channels/${CHANNEL_ID}`);
  const feed = page.getByRole('log', { name: t('chat.feed.label') });
  await expect(feed.getByText('Scroll test message 40', { exact: true })).toBeInViewport();
  await feed.press('Home');
  await expect.poll(() => feed.evaluate((list: { scrollTop: number }) => list.scrollTop)).toBe(0);

  const readingMessage = feed.getByText('Scroll test message 3', { exact: true });
  await expect(readingMessage).toBeInViewport();
  const readingOffset = async () => {
    const [message, list] = await Promise.all([readingMessage.boundingBox(), feed.boundingBox()]);
    if (!message || !list) throw new Error('Reading message and feed must be visible');
    return message.y - list.y;
  };
  const before = await readingOffset();

  published = 41;
  await page.evaluate("window.dispatchEvent(new Event('visibilitychange'))");

  const pill = page.getByRole('button', { name: /^1 new message$/ });
  await expect(pill).toBeVisible();
  await expect(readingMessage).toBeInViewport();
  expect(Math.abs((await readingOffset()) - before)).toBeLessThanOrEqual(1);

  await pill.click();
  await expect(feed.getByText('Scroll test message 41', { exact: true })).toBeInViewport();
  await expect(pill).toBeHidden();
  await expect
    .poll(() =>
      feed.evaluate(
        (list: { scrollHeight: number; clientHeight: number; scrollTop: number }) =>
          list.scrollHeight - list.clientHeight - list.scrollTop,
      ),
    )
    .toBeLessThanOrEqual(1);

  published = 42;
  await page.evaluate("window.dispatchEvent(new Event('visibilitychange'))");

  await expect(feed.getByText('Scroll test message 42', { exact: true })).toBeInViewport({
    ratio: 1,
  });
  await expect(page.getByRole('button', { name: /^\d+ new messages?$/ })).toBeHidden();

  await feed.press('Home');
  await expect(readingMessage).toBeInViewport();

  const { promise: postHeld, resolve: releasePost } = Promise.withResolvers<undefined>();
  await page.route(`**/api/channels/${CHANNEL_ID}/messages*`, async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback();
      return;
    }
    await postHeld;
    await route.abort().catch(() => undefined);
  });

  const ownMessage = 'Scroll test optimistic send';
  try {
    await page.getByLabel(t('chat.composer.label'), { exact: true }).fill(ownMessage);
    await page.getByRole('button', { name: t('chat.composer.send') }).click();
    const pending = feed.getByText(ownMessage, { exact: true });
    await expect(pending).toBeInViewport({ ratio: 1 });
    await expect(feed.getByRole('article').filter({ hasText: ownMessage })).toContainText(
      t('chat.feed.sending'),
    );
  } finally {
    releasePost(undefined);
  }
});

test('does not pull back a scroll without input in the settle after a new message', async ({
  page,
}) => {
  const authorId = randomUUID();
  const messages = scrollTestMessages(42, authorId);
  // Rows of different heights: the ones the scroll up brings in are measured then, and that makes
  // the list repeat its last scroll to the end unless it knows that the reader has left.
  for (const [index, message] of messages.entries()) {
    const lines = (index * 7) % 5;
    message.body += Array.from({ length: lines }, (_, line) => `\n\nline ${String(line + 1)}`).join(
      '',
    );
  }
  let published = 40;
  await serveMessages(page, messages, () => published);

  await page.goto(`/workspaces/${seedWorkspace.slug}/channels/${CHANNEL_ID}`);
  const feed = page.getByRole('log', { name: t('chat.feed.label') });
  await expect(feed.getByText('Scroll test message 40', { exact: true })).toBeInViewport();

  // A find in the page or a screen reader cursor moves the feed with no input event at all. It
  // does so here as soon as the feed has followed the new message, while the list still settles.
  const scrolled = feed.evaluate(
    (list: {
      textContent: string | null;
      scrollHeight: number;
      clientHeight: number;
      scrollTop: number;
    }) =>
      new Promise<void>((done, fail) => {
        // The end held over five looks: the follow is done, the list's own 150 ms are not.
        let held = 0;
        const deadline = Date.now() + 10_000;
        const look = () => {
          const gap = list.scrollHeight - list.clientHeight - list.scrollTop;
          held = gap <= 1 && list.textContent?.includes('Scroll test message 41') ? held + 1 : 0;
          if (held === 5) {
            list.scrollTop -= 900;
            done();
          } else if (Date.now() > deadline) {
            fail(new Error(`the feed did not settle at its end: ${String(gap)} px short of it`));
          } else setTimeout(look, 16);
        };
        look();
      }),
  );
  published = 41;
  await syncFeed(page);
  await scrolled;

  // The proof that the feed kept the reader's place: the next arrival counts on the pill,
  // which only a reader away from the end can ever see. A feed pulled back to the end would
  // follow the arrival instead, and the pill would never appear.
  published = 42;
  await syncFeed(page);
  await expect(page.getByRole('button', { name: /^1 new message$/ })).toBeVisible();
});

test('stays at the end when the last message grows', async ({ page }) => {
  const messages = scrollTestMessages(40, randomUUID());
  await serveMessages(page, messages, () => messages.length);

  await page.goto(`/workspaces/${seedWorkspace.slug}/channels/${CHANNEL_ID}`);
  const feed = page.getByRole('log', { name: t('chat.feed.label') });
  await expect(feed.getByText('Scroll test message 40', { exact: true })).toBeInViewport();

  // The row gets taller below the reader and nothing scrolls: the feed has to notice by itself.
  const last = messages.at(-1)!;
  last.body = Array.from({ length: 12 }, (_, line) => `Grown line ${String(line + 1)}`).join(
    '\n\n',
  );
  last.version = 2;
  await syncFeed(page);
  await expect(feed.getByText('Grown line 12', { exact: true })).toBeInViewport({ ratio: 1 });
  await expect
    .poll(() =>
      feed.evaluate(
        (list: { scrollHeight: number; clientHeight: number; scrollTop: number }) =>
          list.scrollHeight - list.clientHeight - list.scrollTop,
      ),
    )
    .toBeLessThanOrEqual(1);
});

test('a small wheel step up stops the following while messages keep coming', async ({ page }) => {
  const messages = scrollTestMessages(50, randomUUID());
  let published = 40;
  await serveMessages(page, messages, () => published);

  await page.goto(`/workspaces/${seedWorkspace.slug}/channels/${CHANNEL_ID}`);
  const feed = page.getByRole('log', { name: t('chat.feed.label') });
  const reading = feed.getByText('Scroll test message 40', { exact: true });
  await expect(reading).toBeInViewport({ ratio: 1 });
  expect(await settledGap(feed)).toBeLessThanOrEqual(1);

  await feed.hover();
  await page.mouse.wheel(0, -10);
  const topOf = (list: { scrollTop: number }) => list.scrollTop;
  await expect.poll(() => settledGap(feed)).toBeGreaterThan(1);
  const before = await feed.evaluate(topOf);

  const pill = (count: number) =>
    page.getByRole('button', {
      name: t('chat.feed.newMessages', { count: String(count) }),
      exact: true,
    });
  while (published < messages.length) {
    published += 1;
    await syncFeed(page);
    // Each one is counted, however long ago the wheel has turned.
    await expect(pill(published - 40)).toBeVisible();
  }
  expect(Math.abs((await feed.evaluate(topOf)) - before)).toBeLessThanOrEqual(1);
  await expect(reading).toBeInViewport();

  await pill(10).click();
  await expect(feed.getByText('Scroll test message 50', { exact: true })).toBeInViewport({
    ratio: 1,
  });
  expect(await settledGap(feed)).toBeLessThanOrEqual(1);
});

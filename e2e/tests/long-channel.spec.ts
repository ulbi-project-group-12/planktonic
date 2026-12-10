// UL-428: a channel of 10 000 messages (the size of the UL-425 load seed) opens and scrolls to its
// first message and back without freezing. The api is mocked page by page, as in
// message-scroll.spec.ts, so the test needs no seeded database; the feed, its virtual list and its
// page cache are the real ones. With the CPU slowed down ×4 it checks the criteria of the ticket:
// - no main-thread task longer than 200 ms (Long Tasks API);
// - the number of rendered rows does not grow with the scroll (virtualization);
// - the message at the top does not move when an older page is prepended;
// - the page cache stays bounded (CHANNEL_MESSAGES_MAX_PAGES): at the first message the feed is in
//   history mode, and "Back to latest messages" brings the newest end back.
// Images in messages arrive with files (UL-263); this channel has text of varying height only.
import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { t } from '../support/messages.js';
import { seedWorkspace } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';

const CHANNEL_ID = '00000000-0000-7000-8000-000000000428';
const TOTAL = 10_000;
const PAGE = 100;
const LONG_TASK_LIMIT_MS = 200;
/** Rows Virtuoso may render at once: the viewport plus 200 px above and below, with slack. */
const MAX_RENDERED_ROWS = 80;
const MAX_POSITION_SHIFT_PX = 2;

/** The DOM shapes the in-page callbacks touch: this package is typed without the DOM lib. */
interface Box {
  readonly top: number;
  readonly bottom: number;
}
interface Row {
  readonly textContent: string | null;
  getBoundingClientRect(): Box;
}
interface Feed {
  readonly scrollTop: number;
  getBoundingClientRect(): Box;
  querySelectorAll(selector: string): Iterable<Row>;
}

/** Records every long task (> 50 ms) of the page in `window.longTasks`. */
const RECORD_LONG_TASKS = `
  window.longTasks = [];
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) window.longTasks.push(entry.duration);
  }).observe({ type: 'longtask', buffered: true });
`;
const TWO_FRAMES =
  'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))';

const authorId = randomUUID();
const messages = Array.from({ length: TOTAL }, (_, index) => {
  const seq = index + 1;
  // Three heights: one line, a paragraph, a list. Same text for the same seq on every run.
  const extra =
    seq % 7 === 0
      ? '\n\n- first point\n- second point\n- third point'
      : seq % 3 === 0
        ? ` ${'The quick brown fox jumps over the lazy dog. '.repeat(4)}`
        : '';
  return {
    id: randomUUID(),
    channelId: CHANNEL_ID,
    authorId,
    clientMsgId: randomUUID(),
    seq: String(seq),
    body: `Long channel message ${String(seq)}${extra}`,
    createdAt: new Date(1_700_000_000_000 + index * 60_000).toISOString(),
    editedAt: null,
    version: 1,
    deletedAt: null,
    deletedByModerator: false,
  };
});

/** The api's paging: newest page without a cursor, `beforeSeq` older, `afterSeq` newer. */
function page(params: URLSearchParams) {
  const limit = Number(params.get('limit') ?? String(PAGE));
  const before = params.get('beforeSeq');
  const after = params.get('afterSeq');
  if (after !== null) {
    const slice = messages.slice(Number(after), Number(after) + limit);
    return { messages: slice, hasMore: Number(after) + limit < TOTAL };
  }
  const end = before === null ? TOTAL : Number(before) - 1;
  const start = Math.max(0, end - limit);
  return { messages: messages.slice(start, end), hasMore: start > 0 };
}

async function slowDown(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
}

async function renderedRows(feed: Locator): Promise<number> {
  return feed.locator('[data-index]').count();
}

/** The top of the row holding `text`, from the top of the feed; null when it is not rendered. */
async function offsetOf(feed: Locator, text: string): Promise<number | null> {
  return feed.evaluate((list: Feed, wanted: string) => {
    const top = list.getBoundingClientRect().top;
    for (const row of list.querySelectorAll('[data-index]')) {
      if (new RegExp(`${wanted}(?!\\d)`).test(row.textContent ?? ''))
        return row.getBoundingClientRect().top - top;
    }
    return null;
  }, text);
}

/** The first row whose top is inside the feed, with its text and its offset from the feed top. */
async function topRow(feed: Locator): Promise<{ text: string; offset: number } | null> {
  return feed.evaluate((list: Feed) => {
    const top = list.getBoundingClientRect().top;
    for (const row of list.querySelectorAll('[data-index]')) {
      const box = row.getBoundingClientRect();
      if (box.bottom > top + 1) {
        const match = /Long channel message \d+/.exec(row.textContent ?? '');
        if (match) return { text: match[0], offset: box.top - top };
      }
    }
    return null;
  });
}

test('a channel of 10 000 messages scrolls to its first message and back without freezing', async ({
  page: tab,
}) => {
  test.setTimeout(6 * 60_000);
  const requests: string[] = [];
  await tab.route(`**/api/channels/${CHANNEL_ID}/messages*`, async (route) => {
    const url = new URL(route.request().url());
    requests.push(url.search);
    await route.fulfill({ json: page(url.searchParams) });
  });
  await tab.addInitScript(RECORD_LONG_TASKS);
  await slowDown(tab);

  await tab.goto(`/workspaces/${seedWorkspace.slug}/channels/${CHANNEL_ID}`);
  const feed = tab.getByRole('log', { name: t('chat.feed.label') });
  await expect(
    feed.getByText(`Long channel message ${String(TOTAL)}`, { exact: true }),
  ).toBeVisible();

  let maxRows = await renderedRows(feed);
  let maxShift = 0;
  const shifts: string[] = [];

  // Up to the first message: Home reaches the top of what is loaded, the feed loads the page
  // before it, and the row that was on top must stay where it was.
  const first = feed.getByText('Long channel message 1', { exact: true });
  for (let step = 0; step < TOTAL / PAGE + 20 && !(await first.isVisible()); step += 1) {
    const loaded = requests.length;
    await feed.press('Home');
    await expect.poll(() => feed.evaluate((list: Feed) => list.scrollTop)).toBeLessThan(400);
    const anchor = await topRow(feed);
    await expect
      .poll(async () => requests.length > loaded || (await first.isVisible()), { timeout: 15_000 })
      .toBe(true);
    if (anchor !== null && !(await first.isVisible())) {
      // Let the prepended rows render and measure before reading the position again.
      await tab.evaluate(TWO_FRAMES);
      const now = await offsetOf(feed, anchor.text);
      if (now !== null) {
        const shift = Math.abs(now - anchor.offset);
        maxShift = Math.max(maxShift, shift);
        if (shift > MAX_POSITION_SHIFT_PX) shifts.push(`${anchor.text}: ${shift.toFixed(1)} px`);
      }
    }
    maxRows = Math.max(maxRows, await renderedRows(feed));
  }
  await expect(first).toBeVisible();

  expect(requests.some((search) => search.includes('beforeSeq=101'))).toBe(true);
  // The cache keeps at most CHANNEL_MESSAGES_MAX_PAGES pages: the newest edge left it, so the feed
  // is in history mode and offers the way back instead of holding 10 000 messages.
  const back = tab.getByRole('button', { name: t('chat.feed.backToLatest') });
  await expect(back).toBeVisible();
  const last = feed.getByText(`Long channel message ${String(TOTAL)}`, { exact: true });
  await expect(last).toBeHidden();
  await back.click();
  maxRows = Math.max(maxRows, await renderedRows(feed));
  await expect(last).toBeVisible();

  const longTasks = await tab.evaluate<number[]>('window.longTasks');
  test.info().annotations.push(
    { type: 'pages requested', description: String(requests.length) },
    { type: 'max rendered rows', description: String(maxRows) },
    { type: 'max position shift px', description: maxShift.toFixed(1) },
    {
      type: 'longest task ms',
      description: String(Math.round(Math.max(0, ...longTasks))),
    },
  );

  expect(maxRows).toBeLessThanOrEqual(MAX_RENDERED_ROWS);
  expect(shifts).toEqual([]);
  expect(longTasks.filter((duration) => duration > LONG_TASK_LIMIT_MS)).toEqual([]);
});

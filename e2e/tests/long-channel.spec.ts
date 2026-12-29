// UL-428: a channel of 10 000 messages (the size of the UL-425 load seed) opens and scrolls up
// through its history without freezing. Its messages are mocked page by page, as in
// message-scroll.spec.ts, so the test needs only the usual e2e seed, not the 10 000-message one;
// the feed, its virtual list and its page cache are the real ones. With the CPU slowed down ×4 it
// checks the criteria of the ticket:
// - the number of rendered rows does not grow with the scroll (virtualization);
// - the message at the top does not move when an older page is prepended;
// - the page cache stays bounded (CHANNEL_MESSAGES_MAX_PAGES): past it the feed is in history
//   mode, and "Back to latest messages" brings the newest end back;
// - no main-thread task longer than 200 ms (Long Tasks API), after the first load. The longest
//   task is only recorded: a shared CI runner is not the machine the limit is for, and the local
//   default is `next dev`, whose development React is far slower than a release build.
//   LONG_CHANNEL_ENFORCE_TASKS=1 enforces it.
//
// CI walks LONG_CHANNEL_PAGES older pages (four times the cache bound) to stay inside the e2e
// job's time budget. LONG_CHANNEL_FULL=1 walks all 200 pages up to message 1, for a manual run.
// Images in messages arrive with files (UL-263); this channel has text of varying height only.
import { randomUUID } from 'node:crypto';
import type { Locator, Page, Route } from '@playwright/test';
import { t } from '../support/messages.js';
import { seedWorkspace } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';

// The seeded `general` channel of workspace `dev` (TEST_CHANNEL_ID in apps/api/prisma/seed-ids.ts),
// as in message-scroll.spec.ts: the page loads the channel itself from the api, so it must exist
// and be readable by the seeded user. Only its messages are mocked.
const CHANNEL_ID = '00000000-0000-7000-8000-000000000001';
const TOTAL = 10_000;
/** The client's page size (CHANNEL_MESSAGES_LIMIT); the mock honours `limit` either way. */
const PAGE = 50;
const FULL = process.env.LONG_CHANNEL_FULL === '1';
const LONG_CHANNEL_PAGES = 40;
const STEPS = FULL ? TOTAL / PAGE + 5 : LONG_CHANNEL_PAGES;
const LONG_TASK_LIMIT_MS = 200;
// Not E2E_BASE_URL: scripts/e2e.mjs always sets it, whatever serves the web app.
const ENFORCE_TASKS = process.env.LONG_CHANNEL_ENFORCE_TASKS === '1';
/** Rows Virtuoso may render at once: the viewport plus 200 px above and below, with slack. */
const MAX_RENDERED_ROWS = 80;
const MAX_POSITION_SHIFT_PX = 2;
/** The feed corrects its reading position over a few frames after a prepend (RESTORE_FRAMES). */
const SETTLE_FRAMES = 10;

/** The DOM shapes the in-page callbacks touch: this package is typed without the DOM lib. */
interface Box {
  readonly top: number;
  readonly bottom: number;
}
interface Row {
  getAttribute(name: string): string | null;
  getBoundingClientRect(): Box;
}
interface Feed {
  readonly scrollTop: number;
  getBoundingClientRect(): Box;
  querySelector(selector: string): Row | null;
  querySelectorAll(selector: string): Iterable<Row>;
}

/** Records every long task (> 50 ms) of the page in `window.longTasks`. */
const RECORD_LONG_TASKS = `
  window.longTasks = [];
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) window.longTasks.push(entry.duration);
  }).observe({ type: 'longtask', buffered: true });
`;
const settleFrames = `new Promise((done) => {
  let left = ${String(SETTLE_FRAMES)};
  const tick = () => (--left <= 0 ? done(undefined) : requestAnimationFrame(tick));
  requestAnimationFrame(tick);
})`;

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

async function slowDown(tab: Page): Promise<void> {
  const cdp = await tab.context().newCDPSession(tab);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
}

async function renderedRows(feed: Locator): Promise<number> {
  return feed.locator('[data-index]').count();
}

/** The first message row whose bottom is inside the feed: its seq and its offset from the top. */
async function topRow(feed: Locator): Promise<{ seq: number; offset: number } | null> {
  return feed.evaluate((list: Feed) => {
    const top = list.getBoundingClientRect().top;
    for (const row of list.querySelectorAll('[data-message-seq]')) {
      const box = row.getBoundingClientRect();
      if (box.bottom > top + 1) {
        return { seq: Number(row.getAttribute('data-message-seq')), offset: box.top - top };
      }
    }
    return null;
  });
}

/** The offset of message `seq` from the top of the feed; null when it is not rendered. */
async function offsetOf(feed: Locator, seq: number): Promise<number | null> {
  return feed.evaluate((list: Feed, wanted: number) => {
    const row = list.querySelector(`[data-message-seq="${String(wanted)}"]`);
    return row === null ? null : row.getBoundingClientRect().top - list.getBoundingClientRect().top;
  }, seq);
}

test('a channel of 10 000 messages scrolls through its history without freezing', async ({
  page: tab,
}) => {
  test.setTimeout(FULL ? 20 * 60_000 : 5 * 60_000);
  // A new older page (a `beforeSeq` not served before) is held until the test releases it, so
  // every step measures the prepend it caused. While a page is in flight the test presses Home
  // again only to bring the feed to rest at its top; that asks for nothing (`loadOlder` skips
  // while fetching), so the step still measures its own prepend.
  // Everything else is answered at once: the newest page, the catch-up, and a refetch of pages
  // already in the cache, which re-reads their old cursors.
  const held: Route[] = [];
  const served = new Set<string>();
  let olderPages = 0;
  await tab.route(`**/api/channels/${CHANNEL_ID}/messages*`, async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const cursor = params.get('beforeSeq');
    if (cursor !== null && !served.has(cursor)) {
      held.push(route);
      return;
    }
    await route.fulfill({ json: page(params) });
  });
  const release = async (): Promise<void> => {
    for (const route of held.splice(0)) {
      const params = new URL(route.request().url()).searchParams;
      const cursor = params.get('beforeSeq')!;
      if (!served.has(cursor)) olderPages += 1;
      served.add(cursor);
      await route.fulfill({ json: page(params) });
    }
  };
  await tab.addInitScript(RECORD_LONG_TASKS);
  await slowDown(tab);

  await tab.goto(`/workspaces/${seedWorkspace.slug}/channels/${CHANNEL_ID}`);
  const feed = tab.getByRole('log', { name: t('chat.feed.label') });
  const last = feed.getByText(`Long channel message ${String(TOTAL)}`, { exact: true });
  await expect(last).toBeVisible();
  // Measure the scroll, not the page load.
  await tab.evaluate('window.longTasks = []');

  const first = feed.getByText('Long channel message 1', { exact: true });
  let maxRows = await renderedRows(feed);
  let maxShift = 0;
  const shifts: string[] = [];

  for (let step = 0; step < STEPS && !(await first.isVisible()); step += 1) {
    await feed.press('Home');
    await expect
      .poll(async () => held.length > 0 || (await first.isVisible()), { timeout: 15_000 })
      .toBe(true);
    if (held.length === 0) break;
    // The older page is held: the feed comes to rest at its top until it arrives. Home is a
    // smooth scroll; while it runs, Virtuoso measures the rows it scrolls past and corrects the
    // offset with `scrollBy`, and Chromium can then settle the scroll short of the top (0, then
    // 124 px, no script write in between). A reader would press Home again, so the test does
    // too: the page in flight is not asked for twice (`loadOlder` skips while fetching).
    let firstTry = true;
    await expect(async () => {
      if (!firstTry) await feed.press('Home');
      firstTry = false;
      await expect
        .poll(() => feed.evaluate((list: Feed) => list.scrollTop), { timeout: 2_000 })
        .toBeLessThanOrEqual(1);
    }).toPass({ timeout: 15_000 });
    const anchor = await topRow(feed);
    await release();
    if (anchor !== null && anchor.seq > 1) {
      // The row just above the anchor comes from the released page; then let the feed restore.
      // A refetch that starts while the page is held can cancel its fetch; then ask again, but
      // only once the released page had its time to render and nothing was prepended (the feed
      // still at its top). Home after the prepend would scroll past the anchor to the new top.
      const above = feed.locator(`[data-message-seq="${String(anchor.seq - 1)}"]`);
      let firstTry = true;
      await expect(async () => {
        const atTop = await feed.evaluate((list: Feed) => list.scrollTop <= 1);
        if (!firstTry && atTop && (await above.count()) === 0) {
          await feed.press('Home');
          await release();
        }
        firstTry = false;
        await expect(above).toBeAttached({ timeout: 5_000 });
      }).toPass({ timeout: 20_000 });
      await tab.evaluate(settleFrames);
      const now = await offsetOf(feed, anchor.seq);
      if (now !== null) {
        const shift = Math.abs(now - anchor.offset);
        maxShift = Math.max(maxShift, shift);
        if (shift > MAX_POSITION_SHIFT_PX)
          shifts.push(`#${String(anchor.seq)}: ${shift.toFixed(1)} px`);
      }
    }
    maxRows = Math.max(maxRows, await renderedRows(feed));
  }
  expect(olderPages).toBeGreaterThanOrEqual(FULL ? TOTAL / PAGE - 1 : STEPS);
  if (FULL) await expect(first).toBeVisible();

  // The cache keeps at most CHANNEL_MESSAGES_MAX_PAGES pages: the newest edge left it, so the feed
  // is in history mode and offers the way back instead of holding every page it read.
  const back = tab.getByRole('button', { name: t('chat.feed.backToLatest') });
  await expect(back).toBeVisible();
  await expect(last).toBeHidden();
  await back.click();
  await expect(last).toBeVisible();
  maxRows = Math.max(maxRows, await renderedRows(feed));

  const longTasks = await tab.evaluate<number[]>('window.longTasks');
  const longest = Math.round(Math.max(0, ...longTasks));
  test.info().annotations.push(
    { type: 'older pages', description: String(olderPages) },
    { type: 'max rendered rows', description: String(maxRows) },
    { type: 'max position shift px', description: maxShift.toFixed(1) },
    {
      type: `longest task ms (${ENFORCE_TASKS ? 'enforced' : 'recorded'})`,
      description: String(longest),
    },
  );

  expect(maxRows).toBeLessThanOrEqual(MAX_RENDERED_ROWS);
  expect(shifts).toEqual([]);
  if (ENFORCE_TASKS) {
    expect(longTasks.filter((duration) => duration > LONG_TASK_LIMIT_MS)).toEqual([]);
  }
});

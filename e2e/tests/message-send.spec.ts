import { randomUUID } from 'node:crypto';
import { t } from '../support/messages.js';
import { seedWorkspace } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';

/**
 * UL-193: the send pipeline must own its offline/cancel behavior in a real browser. React
 * Query pauses a default mutation while its onlineManager is offline (DevTools offline fires
 * the browser `offline` event), so before the fix an offline send hung in "Sending…" forever,
 * Cancel could not reach it, and the paused send delivered the cancelled message on reconnect.
 */

const CHANNEL_ID = '00000000-0000-7000-8000-000000000001';
const CHANNEL_PATH = `/workspaces/${seedWorkspace.slug}/channels/${CHANNEL_ID}`;
const MESSAGES_URL = `/api/channels/${CHANNEL_ID}/messages`;

/** A UUIDv7 for `clientMsgId`: the API contract accepts only v7 keys (UL-126). */
function newClientMsgId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let rest = Date.now();
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  bytes[6] = 0x70 | ((bytes[6] ?? 0) & 0x0f);
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Installs a one-shot browser `online` listener; evaluate and await before restoring the
 * network, so the event cannot fire before the listener exists. */
const ARM_ONLINE_LISTENER =
  "void (window.__ul193Online = new Promise((resolve) => addEventListener('online', resolve, { once: true })))";
/** Awaits the armed `online` listener. */
const NEXT_ONLINE_EVENT = 'window.__ul193Online';
/** One animation frame in the page; two give React its commit / React Query its cycle. */
const NEXT_FRAME = 'new Promise(requestAnimationFrame)';
/** Records the timestamp of the next click (capture phase, one-shot); await before clicking. */
const ARM_CLICK_TIMESTAMP =
  "void (window.__ul193ClickAt = -1, document.addEventListener('click', () => { window.__ul193ClickAt = performance.now(); }, { capture: true, once: true }))";
/** Milliseconds from the recorded click until the composer button loses `data-loading`, polled
 * per animation frame; -1 when it is still loading after 5 s. No auto-waiting assertions. */
const CLEARED_SINCE_CLICK = `new Promise((resolve) => {
  const started = window.__ul193ClickAt;
  const check = () => {
    const submit = document.querySelector(
      'form[aria-label="${t('chat.composer.form')}"] button[type="submit"]',
    );
    if (started < 0 || !submit) resolve(-1);
    else if (!submit.hasAttribute('data-loading')) resolve(Math.round(performance.now() - started));
    else if (performance.now() - started > 5000) resolve(-1);
    else requestAnimationFrame(check);
  };
  check();
})`;

async function openChannel(page: import('@playwright/test').Page) {
  await page.goto(CHANNEL_PATH);
  await expect(page.getByRole('heading', { level: 1, name: 'general' })).toBeVisible();
  // The feed is ready when the first page of history rendered (list or empty state).
  await expect(
    page
      .getByRole('log', { name: t('chat.feed.label') })
      .or(page.getByText(t('chat.feed.emptyTitle'))),
  ).toBeVisible();
}

test('fails fast when the browser is offline and never delivers the message behind the user', async ({
  page,
  context,
}) => {
  const marker = `ul193-${randomUUID()}`;
  const posts: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes(MESSAGES_URL)) {
      posts.push(request.url());
    }
  });

  await openChannel(page);
  await context.setOffline(true);
  try {
    await page.getByLabel(t('chat.composer.label'), { exact: true }).fill(marker);
    await page.getByRole('button', { name: t('chat.composer.send') }).click();

    // The row turns into a final failure fast instead of hanging in "Sending…", and the
    // composer is ready for the next message right away.
    const notSentText = t('chat.feed.notSent', { reason: t('chat.feed.failure.network') });
    const row = page
      .getByRole('log', { name: t('chat.feed.label') })
      .getByRole('article')
      .filter({ hasText: marker });
    await expect(row).toContainText(notSentText);
    await expect(row.getByRole('button', { name: t('common.actions.retry') })).toBeVisible();
    // Not loading: the composer button is back to its "Send" name and carries no loading
    // marker (it is disabled only because the draft is empty now).
    const sendButton = page.getByRole('button', { name: t('chat.composer.send') });
    await expect(sendButton).toBeVisible();
    await expect(sendButton).not.toHaveAttribute('data-loading', 'true');
    expect(posts).toHaveLength(0);

    // Restore the network and give a paused mutation its chance to resume: only after the
    // browser's `online` event and a React Query cycle may the failed row be re-read and the
    // absence of a hidden POST asserted.
    await page.evaluate(ARM_ONLINE_LISTENER);
    await context.setOffline(false);
    await page.evaluate(NEXT_ONLINE_EVENT);
    await page.evaluate(NEXT_FRAME);
    await page.evaluate(NEXT_FRAME);
    await expect(row).toContainText(notSentText);
    expect(posts).toHaveLength(0);

    // Retry with the network back delivers the same message exactly once. The wait is for the
    // real POST answer first, so an intermediate pending state or a failed retry (5xx) cannot
    // pass for success; the final checks then run on the confirmed row.
    const retryResponse = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().includes(MESSAGES_URL),
    );
    await row.getByRole('button', { name: t('common.actions.retry') }).click();
    expect((await retryResponse).ok()).toBe(true);
    await expect(row).not.toContainText(t('chat.feed.sending'));
    await expect(row).not.toContainText(notSentText);
    await expect(
      page.getByRole('log', { name: t('chat.feed.label') }).getByText(marker),
    ).toHaveCount(1);
    await expect(sendButton).toBeVisible();
    expect(await sendButton.getAttribute('data-loading')).toBeNull();
    expect(posts).toHaveLength(1);
  } finally {
    await context.setOffline(false);
  }
});

test('cancel before the server processes the POST clears within a frame and the abandoned answer does not resurrect the message', async ({
  page,
}) => {
  const marker = `ul193-${randomUUID()}`;
  const followUp = `ul193-${randomUUID()}`;

  // Hold POST requests so the send stays pending until the test releases them. The gate is
  // released and the route removed in `finally`, so a failed assertion cannot leave a hanging
  // handler behind. This scenario covers cancellation before the server has processed the POST:
  // the client aborts the request and removes the optimistic row, so the message must not
  // reappear even if a late response arrives.
  let releasePosts: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    releasePosts = resolve;
  });
  const routePattern = `**${MESSAGES_URL}*`;
  await page.route(routePattern, async (route) => {
    if (route.request().method() === 'POST') await held;
    await route.continue().catch(() => undefined);
  });

  try {
    await openChannel(page);
    const list = page.getByRole('log', { name: t('chat.feed.label') });

    const firstPost = page.waitForRequest(
      (request) => request.method() === 'POST' && request.url().includes(MESSAGES_URL),
    );
    await page.getByLabel(t('chat.composer.label'), { exact: true }).fill(marker);
    await page.getByRole('button', { name: t('chat.composer.send') }).click();
    await firstPost;

    const row = list.getByRole('article').filter({ hasText: marker });
    await expect(row).toContainText(t('chat.feed.sending'));
    // One locator for the composer button in either state, so the one-shot reads below never
    // wait for a name change.
    const composerButton = page.getByRole('button', {
      name: new RegExp(`^(${t('chat.composer.send')}|${t('chat.composer.sending')})$`),
    });
    expect(await composerButton.getAttribute('data-loading')).toBe('true');

    // Cancel, then give React two animation frames: enough to commit the cancel, far less
    // than any network settle or the send timeout, so a delayed clear fails these one-shot
    // reads.
    const aborted = page.waitForEvent('requestfailed', (request) =>
      request.url().includes(MESSAGES_URL),
    );
    await row.getByRole('button', { name: t('common.actions.cancel') }).click();
    await page.evaluate(NEXT_FRAME);
    await page.evaluate(NEXT_FRAME);
    expect(await composerButton.getAttribute('data-loading')).toBeNull();
    expect(await list.getByText(marker).count()).toBe(0);
    await aborted;

    // Let requests through again and send another message. The wait is for the real POST
    // answer first, then the confirmed state: no "Sending…", no failure caption, exactly one
    // row — and the cancelled message must still be gone afterwards.
    releasePosts();
    const followUpResponse = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().includes(MESSAGES_URL),
    );
    await page.getByLabel(t('chat.composer.label'), { exact: true }).fill(followUp);
    await page.getByRole('button', { name: t('chat.composer.send') }).click();
    expect((await followUpResponse).ok()).toBe(true);
    const followUpRow = list.getByRole('article').filter({ hasText: followUp });
    await expect(followUpRow).not.toContainText(t('chat.feed.sending'));
    await expect(followUpRow).not.toContainText(
      new RegExp(t('chat.feed.notSent', { reason: '.*' })),
    );
    await expect(list.getByText(followUp)).toHaveCount(1);
    await expect(list.getByText(marker)).toHaveCount(0);
  } finally {
    releasePosts();
    await page.unroute(routePattern);
  }
});

test('cancel clears the composer promptly with a full feed and a throttled CPU', async ({
  page,
  context,
}) => {
  const marker = `ul193-${randomUUID()}`;

  // A feed at the page-size cap of confirmed messages: without the memoized message rows, the
  // cancel's React commit re-parses the Markdown of every mounted row and holds the composer's
  // visual clear hostage (UL-193; with the virtual feed at 6× CPU throttle: ~0.8 s unmemoized
  // vs ~0.4 s memoized — before UL-189's virtualization it was ~0.7 s vs ~0.09 s on a plain
  // fifty-row list). The API wants the in-memory Bearer token, so trade the stored refresh
  // cookie for one first.
  const refresh = await page.request.post('/api/auth/refresh');
  expect(refresh.ok()).toBe(true);
  const { accessToken } = (await refresh.json()) as { accessToken: string };
  for (let index = 0; index < 50; index += 1) {
    const response = await page.request.post(MESSAGES_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      data: {
        clientMsgId: newClientMsgId(),
        body: `filler ${String(index)} with **bold**, _emphasis_ and \`code\` to parse`,
      },
    });
    expect(response.status(), await response.text()).toBe(201);
  }

  let releasePosts: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    releasePosts = resolve;
  });
  const routePattern = `**${MESSAGES_URL}*`;
  await page.route(routePattern, async (route) => {
    if (route.request().method() === 'POST') await held;
    await route.continue().catch(() => undefined);
  });
  const cdp = await context.newCDPSession(page);

  try {
    // The virtual feed mounts only the tail of the page, so the full load is proven by the GET
    // answer itself: the newest server page carries all fifty filler messages.
    const fullPage = page.waitForResponse(async (response) => {
      if (response.request().method() !== 'GET' || !response.url().includes(MESSAGES_URL)) {
        return false;
      }
      const body = (await response.json().catch(() => undefined)) as
        { messages?: unknown[] } | undefined;
      return Array.isArray(body?.messages) && body.messages.length === 50;
    });
    await openChannel(page);
    await fullPage;
    const list = page.getByRole('log', { name: t('chat.feed.label') });
    // The virtual list opens at the newest end: the last filler row is mounted and visible.
    await expect(list.getByText(/filler 49/)).toBeVisible();
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });

    await page.getByLabel(t('chat.composer.label'), { exact: true }).fill(marker);
    await page.getByRole('button', { name: t('chat.composer.send') }).click();
    const row = list.getByRole('article').filter({ hasText: marker });
    await expect(row).toContainText(t('chat.feed.sending'));

    await page.evaluate(ARM_CLICK_TIMESTAMP);
    await row.getByRole('button', { name: t('common.actions.cancel') }).click();
    const clearedMs = await page.evaluate<number>(CLEARED_SINCE_CLICK);
    // Wall-clock budget between the measured populations at 6× throttle with the virtual feed:
    // ~380-430 ms with the memoized rows, ~790-830 ms without (the pre-virtualization feed
    // cleared in ~90 ms; the virtual list's own commit is the new baseline). The strict memo
    // guard is the render-count test in channel-view.test.tsx.
    expect(clearedMs).toBeGreaterThanOrEqual(0);
    expect(clearedMs).toBeLessThan(600);
    expect(await list.getByText(marker).count()).toBe(0);
  } finally {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => undefined);
    releasePosts();
    await page.unroute(routePattern);
  }
});

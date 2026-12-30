import { randomUUID } from 'node:crypto';
import { newClientMsgId } from '../support/client-msg-id.js';
import { t } from '../support/messages.js';
import { seedWorkspace } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';
import { resetMessageSendQuota } from '../support/rate-limits.js';

/**
 * UL-193: the send pipeline must own its offline behavior in a real browser. React Query pauses
 * a default mutation while its onlineManager is offline (DevTools offline fires the browser
 * `offline` event), so before the fix an offline send hung in "Sending…" forever and the paused
 * send delivered the message behind the user's back on reconnect. A send whose answer is lost
 * may still have been stored: it is confirmed from the newest page, or only hidden, never
 * "deleted" (an in-flight send has no Cancel at all).
 */

const CHANNEL_ID = '00000000-0000-7000-8000-000000000001';
const CHANNEL_PATH = `/workspaces/${seedWorkspace.slug}/channels/${CHANNEL_ID}`;
const MESSAGES_URL = `/api/channels/${CHANNEL_ID}/messages`;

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
/** Milliseconds from the recorded click until no feed row contains `marker`, polled per
 * animation frame; -1 when it is still there after 5 s. No auto-waiting assertions. */
function clearedSinceClick(marker: string): string {
  return `new Promise((resolve) => {
  const started = window.__ul193ClickAt;
  const check = () => {
    const feed = document.querySelector('[role="log"][aria-label="${t('chat.feed.label')}"]');
    const present = feed !== null && (feed.textContent ?? '').includes(${JSON.stringify(marker)});
    if (started < 0 || feed === null) resolve(-1);
    else if (!present) resolve(Math.round(performance.now() - started));
    else if (performance.now() - started > 5000) resolve(-1);
    else requestAnimationFrame(check);
  };
  check();
})`;
}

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

    // The row turns into a failure fast instead of hanging in "Sending…", and the composer is
    // ready for the next message right away.
    const notSentText = t('chat.feed.notSent', { reason: t('chat.feed.failure.offline') });
    const row = page
      .getByRole('log', { name: t('chat.feed.label') })
      .getByRole('article')
      .filter({ hasText: marker });
    await expect(row).toContainText(notSentText);
    await expect(row.getByRole('button', { name: t('common.actions.retry') })).toBeVisible();
    // Nothing left the browser, so the row can really be deleted (not only hidden).
    await expect(row.getByRole('button', { name: t('chat.feed.dismiss') })).toBeVisible();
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

// The two tests that drop a request. In WebKit the requests of a page that the service worker
// controls pass by `page.route`, even though public/sw.js has no fetch handler, so the worker is
// blocked for these two, in that engine only.
test.describe(() => {
  test.use({
    serviceWorkers: async ({ browserName }, use) => {
      await use(browserName === 'webkit' ? 'block' : 'allow');
    },
  });

  test('a send whose answer is lost after the server stored it is confirmed, not failed', async ({
    page,
  }) => {
    const marker = `ul193-${randomUUID()}`;

    // The POST reaches the API (the message is stored and broadcast), then the connection drops
    // before the browser sees the 201: the client cannot know the outcome from the request alone.
    const routePattern = `**${MESSAGES_URL}*`;
    let dropped = 0;
    await page.route(routePattern, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue().catch(() => undefined);
        return;
      }
      // Counted before the answer: the message's event may confirm the row first.
      dropped += 1;
      await route.fetch().catch(() => undefined);
      await route.abort('failed').catch(() => undefined);
    });

    try {
      await openChannel(page);
      const list = page.getByRole('log', { name: t('chat.feed.label') });
      await page.getByLabel(t('chat.composer.label'), { exact: true }).fill(marker);
      await page.getByRole('button', { name: t('chat.composer.send') }).click();

      // An in-flight send offers no Cancel: the server may already have stored it.
      const row = list.getByRole('article').filter({ hasText: marker });
      await expect(row.getByRole('button', { name: t('common.actions.cancel') })).toHaveCount(0);

      // The newest page is read after the lost answer and confirms the stored message: one
      // ordinary row, no failure caption, no Retry/Hide.
      await expect(row).not.toContainText(t('chat.feed.sending'));
      await expect(row).not.toContainText(new RegExp(t('chat.feed.notSent', { reason: '.*' })));
      await expect(row.getByRole('button', { name: t('common.actions.retry') })).toHaveCount(0);
      await expect(row.getByRole('button', { name: t('chat.feed.hide') })).toHaveCount(0);
      await expect(list.getByText(marker)).toHaveCount(1);
      // The route took the POST: without this the test passes on an ordinary send.
      expect(dropped).toBeGreaterThan(0);
    } finally {
      await page.unroute(routePattern);
    }
  });

  test('a send that never reached the server is only hidden, and focus returns to the composer', async ({
    page,
  }) => {
    const marker = `ul193-${randomUUID()}`;

    // The connection fails before the API sees the POST. To the browser this looks exactly like a
    // lost answer, so the row offers Hide (the outcome is unknown), not Delete.
    const routePattern = `**${MESSAGES_URL}*`;
    let dropped = 0;
    await page.route(routePattern, async (route) => {
      if (route.request().method() === 'POST') {
        dropped += 1;
        await route.abort('failed');
      } else await route.continue().catch(() => undefined);
    });

    try {
      await openChannel(page);
      const list = page.getByRole('log', { name: t('chat.feed.label') });
      const composer = page.getByLabel(t('chat.composer.label'), { exact: true });
      await composer.fill(marker);
      await page.getByRole('button', { name: t('chat.composer.send') }).click();

      const row = list.getByRole('article').filter({ hasText: marker });
      await expect.poll(() => dropped, 'the route took the POST').toBeGreaterThan(0);
      await expect(row).toContainText(
        t('chat.feed.notSent', { reason: t('chat.feed.failure.network') }),
      );
      await expect(row.getByRole('button', { name: t('chat.feed.dismiss') })).toHaveCount(0);
      const reread = page.waitForResponse(
        (response) =>
          response.request().method() === 'GET' && response.url().includes(MESSAGES_URL),
      );
      await row.getByRole('button', { name: t('chat.feed.hide') }).click();

      // Hiding reads the newest page again; nothing was stored, so the message stays gone.
      expect((await reread).ok()).toBe(true);
      await expect(list.getByText(marker)).toHaveCount(0);
      await expect(composer).toBeFocused();
    } finally {
      await page.unroute(routePattern);
    }
  });
});

test('deleting a failed send clears it promptly with a full feed and a throttled CPU', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'UL-743: the 6x CPU throttle this time budget is set for exists only in the Chromium DevTools protocol',
  );
  const marker = `ul193-${randomUUID()}`;

  // A feed at the page-size cap of confirmed messages: without the memoized message rows, the
  // delete's React commit re-parses the Markdown of every mounted row and holds the composer's
  // visual clear hostage (UL-193; with the virtual feed at 6× CPU throttle: ~0.8 s unmemoized
  // vs ~0.4 s memoized — before UL-189's virtualization it was ~0.7 s vs ~0.09 s on a plain
  // fifty-row list). The API wants the in-memory Bearer token, so trade the stored refresh
  // cookie for one first.
  const refresh = await page.request.post('/api/auth/refresh');
  expect(refresh.ok()).toBe(true);
  const { accessToken } = (await refresh.json()) as { accessToken: string };
  for (let index = 0; index < 50; index += 1) {
    // Fifty sends in a row are far over the per-user send limit (UL-417: 5 per 5 s).
    if (index % 5 === 0) await resetMessageSendQuota();
    const response = await page.request.post(MESSAGES_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      data: {
        clientMsgId: newClientMsgId(),
        body: `filler ${String(index)} with **bold**, _emphasis_ and \`code\` to parse`,
      },
    });
    expect(response.status(), await response.text()).toBe(201);
  }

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

    // Offline: the send fails at once and certainly was not stored, so it can be deleted.
    await context.setOffline(true);
    // A shared runner can stall any single measurement, so the best of several deletes counts:
    // a stall only ever adds time, while an unmemoized feed is slow every time.
    const clearedTimes: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const text = `${marker}-${String(attempt)}`;
      await page.getByLabel(t('chat.composer.label'), { exact: true }).fill(text);
      await page.getByRole('button', { name: t('chat.composer.send') }).click();
      const row = list.getByRole('article').filter({ hasText: text });
      await expect(row).toContainText(
        t('chat.feed.notSent', { reason: t('chat.feed.failure.offline') }),
      );

      await page.evaluate(ARM_CLICK_TIMESTAMP);
      await row.getByRole('button', { name: t('chat.feed.dismiss') }).click();
      clearedTimes.push(await page.evaluate<number>(clearedSinceClick(text)));
      await expect(list.getByText(text)).toHaveCount(0);
    }
    // Wall-clock budget carried over from the former Cancel measurement of the same commit (an
    // outgoing row leaving the feed) at 6× throttle with the virtual feed: ~380-430 ms with the
    // memoized rows, ~790-830 ms without. The strict memo guard is the render-count test in
    // channel-view.test.tsx.
    const measured = `deletes cleared in ${clearedTimes.join(', ')} ms`;
    test.info().annotations.push({ type: 'timing', description: measured });
    expect(Math.min(...clearedTimes), measured).toBeGreaterThanOrEqual(0);
    expect(Math.min(...clearedTimes), measured).toBeLessThan(600);
  } finally {
    await context.setOffline(false);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => undefined);
  }
});

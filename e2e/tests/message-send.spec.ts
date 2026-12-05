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

/** Installs a one-shot browser `online` listener; evaluate and await before restoring the
 * network, so the event cannot fire before the listener exists. */
const ARM_ONLINE_LISTENER =
  "void (window.__ul193Online = new Promise((resolve) => addEventListener('online', resolve, { once: true })))";
/** Awaits the armed `online` listener. */
const NEXT_ONLINE_EVENT = 'window.__ul193Online';
/** One animation frame in the page; two give React its commit / React Query its cycle. */
const NEXT_FRAME = 'new Promise(requestAnimationFrame)';

async function openChannel(page: import('@playwright/test').Page) {
  await page.goto(CHANNEL_PATH);
  await expect(page.getByRole('heading', { level: 1, name: 'general' })).toBeVisible();
  // The feed is ready when the first page of history rendered (list or empty state).
  await expect(
    page
      .getByRole('list', { name: t('chat.feed.label') })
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
      .getByRole('list', { name: t('chat.feed.label') })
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
      page.getByRole('list', { name: t('chat.feed.label') }).getByText(marker),
    ).toHaveCount(1);
    await expect(sendButton).toBeVisible();
    expect(await sendButton.getAttribute('data-loading')).toBeNull();
    expect(posts).toHaveLength(1);
  } finally {
    await context.setOffline(false);
  }
});

test('cancel while sending clears within a frame and the abandoned answer does not resurrect the message', async ({
  page,
}) => {
  const marker = `ul193-${randomUUID()}`;
  const followUp = `ul193-${randomUUID()}`;

  // Hold POST answers so the send stays pending until the test releases them. The gate is
  // released and the route removed in `finally`, so a failed assertion cannot leave a hanging
  // handler behind.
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
    const list = page.getByRole('list', { name: t('chat.feed.label') });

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

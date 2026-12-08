import { randomUUID } from 'node:crypto';
import { t } from '../support/messages.js';
import { seedWorkspace } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';

const CHANNEL_ID = '00000000-0000-7000-8000-000000000001';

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

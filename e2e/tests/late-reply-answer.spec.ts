import { randomUUID } from 'node:crypto';
import { PRODUCT_SLUG } from '@app/config/product';
import { expect, type Page, test } from '@playwright/test';
import {
  chooseMessageAction,
  messageRow,
  openOwnerApi,
  uniqueId,
} from '../support/channel-scenario.js';
import { loginAsSeedUser, signOut, submitPasswordLogin, userMenu } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';

/**
 * UL-897: a reply can be answered after its author has signed out. The answer is theirs: it must
 * not get into the thread that the next person has open in the same tab.
 */

// The subject is signing in and out, so the test starts as a guest and leaves the saved session alone.
test.use({ storageState: { cookies: [], origins: [] } });

/** What this browser keeps of the messages that are not confirmed (`outbox-storage.ts`). */
function storedSends(page: Page): Promise<string[]> {
  return page.evaluate(`new Promise((resolve) => {
    const opening = indexedDB.open('${PRODUCT_SLUG}_outbox');
    // Not there yet: the app has to be the one that creates it.
    opening.onupgradeneeded = () => opening.transaction.abort();
    opening.onerror = () => resolve([]);
    opening.onsuccess = () => {
      const reading = opening.result.transaction('sends').objectStore('sends').getAll();
      reading.onsuccess = () => {
        opening.result.close();
        resolve(reading.result.map((send) => send.row.body));
      };
    };
  })`);
}

function threadOf(page: Page) {
  const panel = page.getByRole('complementary', { name: t('chat.thread.label') });
  return {
    replies: panel.getByRole('log'),
    composer: panel.getByPlaceholder(t('chat.thread.placeholder')),
    send: panel.getByRole('button', { name: t('chat.composer.send') }),
  };
}

test('a reply answered after a sign-out does not reach the next person in the tab', async ({
  page,
  baseURL,
}) => {
  const { member, owner } = seedUsers;
  const root = `root ${uniqueId()}`;
  const late = `late ${uniqueId()}`;
  const own = `own ${uniqueId()}`;
  const api = await openOwnerApi(baseURL!);
  try {
    const channel = await api.createChannel('PUBLIC');
    await api.send(channel.id, root);
    await loginAsSeedUser(page, member);
    await page.goto(channel.path);
    await expect(messageRow(page, root)).toBeVisible();
    await chooseMessageAction(page, root, t('chat.feed.replyInThreadAction'));
    const thread = threadOf(page);

    // The member's reply waits for its answer. It never reaches the api: there the next person
    // would rightly find it. The answer is the reply as the api would return it.
    let answer: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const isReply = (url: string) => /\/messages\/[^/]+\/replies$/.test(new URL(url).pathname);
    await page.route(
      (url) => isReply(url.href),
      async (route) => {
        const request = route.request();
        if (request.method() !== 'POST') return route.fallback();
        const sent = request.postDataJSON() as { clientMsgId: string; body: string };
        if (sent.body !== late) return route.fallback();
        await released;
        return route.fulfill({
          status: 201,
          json: {
            ...sent,
            id: randomUUID(),
            channelId: channel.id,
            authorId: randomUUID(),
            parentId: new URL(request.url()).pathname.split('/').at(-2),
            threadSeq: 1,
            createdAt: new Date().toISOString(),
            version: 1,
            editedAt: null,
            deletedAt: null,
            deletedByModerator: false,
          },
        });
      },
    );
    await thread.composer.fill(late);
    await thread.send.click();
    await expect(thread.replies.getByText(late, { exact: true })).toBeVisible();
    await expect.poll(() => storedSends(page)).toEqual([late]);

    await signOut(page, member.name);
    await expect.poll(() => storedSends(page)).toEqual([]);

    // The next person comes to the same thread without a reload, which would drop the request.
    await submitPasswordLogin(page, owner);
    await expect(userMenu(page, owner.name)).toBeVisible();
    await page.getByRole('link', { name: new RegExp(seedWorkspace.name) }).click();
    await page
      .getByRole('navigation', { name: t('channel.sidebar.label') })
      .getByRole('link', { name: channel.name })
      .click();
    await expect(messageRow(page, root)).toBeVisible();
    await chooseMessageAction(page, root, t('chat.feed.replyInThreadAction'));
    await expect(thread.replies.getByText(root, { exact: true })).toBeVisible();
    const answered = page.waitForResponse(
      (response) => response.request().method() === 'POST' && isReply(response.url()),
    );
    answer();
    await (await answered).finished();

    // A reply of their own goes the same way after it: by then the late answer has been dealt with.
    await thread.composer.fill(own);
    await thread.send.click();
    const ownRow = thread.replies.getByRole('article').filter({ hasText: own });
    await expect(ownRow).toBeVisible();
    await expect(ownRow.getByText(t('chat.feed.sending'))).toHaveCount(0);
    await expect(page.getByText(late)).toHaveCount(0);
    expect(await storedSends(page)).toEqual([]);
  } finally {
    await api.dispose();
  }
});

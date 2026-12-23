import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { newClientMsgId } from '../support/client-msg-id.js';
import { openOnDistinctInstances, type BoundBrowser } from '../support/instances.js';
import { loginAsSeedUser } from '../support/login.js';
import { t } from '../support/messages.js';
import { resetMessageSendQuota } from '../support/rate-limits.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';

// UL-851 on the two-api stand (`pnpm e2e:multi`): the member reads a thread, and the owner replies
// in it from a browser bound to the other api replica.

/** The seeded `general` channel of workspace `dev`, open to both seed users. */
const CHANNEL_ID = '00000000-0000-7000-8000-000000000001';

/** A thread of the member's own with these replies; answers its root's id. */
async function createThread(
  request: APIRequestContext,
  name: string,
  replies: readonly string[],
): Promise<string> {
  const login = await request.post('/api/auth/login', {
    data: { email: seedUsers.member.email, password: seedUsers.member.password },
  });
  expect(login.status()).toBe(200);
  const { accessToken } = (await login.json()) as { accessToken: string };
  const post = async (path: string, body: string) => {
    const response = await request.post(path, {
      headers: { Authorization: `Bearer ${accessToken}` },
      data: { clientMsgId: newClientMsgId(), body },
    });
    expect(response.status(), await response.text()).toBe(201);
    return ((await response.json()) as { id: string }).id;
  };
  const messages = `/api/channels/${CHANNEL_ID}/messages`;
  await resetMessageSendQuota();
  const rootId = await post(messages, `${name} root`);
  for (const [index, reply] of replies.entries()) {
    // Far over the per-user send limit (UL-417: 5 per 5 s).
    if (index % 4 === 0) await resetMessageSendQuota();
    await post(`${messages}/${rootId}/replies`, reply);
  }
  return rootId;
}

/** The button of new replies: every step here has one of them to show. */
const ONE_NEW_REPLY = t('chat.thread.newReplies', { count: '1' });

function threadOf(page: Page) {
  const panel = page.getByRole('complementary', { name: t('chat.thread.label') });
  const list = panel.getByRole('log');
  return {
    list,
    composer: panel.getByPlaceholder(t('chat.thread.placeholder')),
    send: panel.getByRole('button', { name: t('chat.composer.send') }),
    loadMore: panel.getByRole('button', { name: t('chat.thread.loadMore') }),
    pill: panel.getByRole('button', { name: ONE_NEW_REPLY }),
    top: () => list.evaluate((element: { scrollTop: number }) => element.scrollTop),
    height: () => list.evaluate((element: { clientHeight: number }) => element.clientHeight),
  };
}

test.describe('new replies in an open thread on two api instances', () => {
  let browsers: BoundBrowser[] = [];

  test.afterEach(async () => {
    await Promise.all(browsers.map(({ context }) => context.close()));
    browsers = [];
  });

  test('a reader at the end sees them, and one who scrolled up is told and not moved', async ({
    browser,
    baseURL,
    locale,
    request,
  }) => {
    const name = `Thread ${randomUUID().slice(0, 8)}`;
    const lines = Array.from({ length: 12 }, (_, line) => `line ${String(line + 1)}`);
    const rootId = await createThread(
      request,
      name,
      [1, 2, 3, 4].map((reply) => [...lines, `${name} filler ${String(reply)}`].join('\n\n')),
    );
    browsers = await openOnDistinctInstances(browser, 2, { baseURL, locale });
    const [{ page: owner }, { page: member }] = browsers as [BoundBrowser, BoundBrowser];
    await loginAsSeedUser(owner, seedUsers.owner);
    await loginAsSeedUser(member, seedUsers.member);
    const path = `/workspaces/${seedWorkspace.slug}/channels/${CHANNEL_ID}?thread=${rootId}`;
    await member.goto(path);
    await owner.goto(path);
    const reading = threadOf(member);
    const writing = threadOf(owner);
    const reply = async (text: string) => {
      await writing.composer.fill(text);
      await writing.send.click();
    };
    const shown = (text: string) => reading.list.getByText(text, { exact: true });

    await test.step('at the end, a new reply comes into view', async () => {
      await expect(shown(`${name} filler 4`)).toBeAttached();
      await reading.list.hover();
      await member.mouse.wheel(0, 10_000);
      await expect(shown(`${name} filler 4`)).toBeInViewport({ ratio: 1 });

      await reply(`${name} first`);

      await expect(shown(`${name} first`)).toBeInViewport({ ratio: 1 });
      await expect(reading.pill).toBeHidden();
    });

    await test.step('scrolled up, the panel stays and counts, and the button leads on', async () => {
      await reading.list.hover();
      await member.mouse.wheel(0, -10_000);
      await expect.poll(reading.top).toBe(0);

      await reply(`${name} second`);

      await expect(reading.pill).toHaveText(ONE_NEW_REPLY);
      expect(await reading.top()).toBe(0);
      await expect(shown(`${name} second`)).not.toBeInViewport();

      await reading.pill.click();
      await expect(shown(`${name} second`)).toBeInViewport({ ratio: 1 });
      await expect(reading.pill).toBeHidden();
    });

    await test.step('a growing composer does not cover the last reply', async () => {
      const before = await reading.height();
      await reading.composer.fill(['one', 'two', 'three', 'four', 'five', 'six'].join('\n'));
      await expect.poll(reading.height).toBeLessThan(before);
      await expect(shown(`${name} second`)).toBeInViewport({ ratio: 1 });
    });
  });

  test('the button of new replies leaves "Load more" free on a wide and a narrow screen', async ({
    browser,
    baseURL,
    locale,
    request,
  }) => {
    const name = `Pages ${randomUUID().slice(0, 8)}`;
    // One reply more than a page of the panel holds.
    const replies = Array.from({ length: 51 }, (_, index) => `${name} filler ${String(index + 1)}`);
    const rootId = await createThread(request, name, replies);
    browsers = await openOnDistinctInstances(browser, 2, { baseURL, locale });
    const [{ page: owner }, { page: member }] = browsers as [BoundBrowser, BoundBrowser];
    await loginAsSeedUser(owner, seedUsers.owner);
    await loginAsSeedUser(member, seedUsers.member);
    const path = `/workspaces/${seedWorkspace.slug}/channels/${CHANNEL_ID}?thread=${rootId}`;
    await member.goto(path);
    await owner.goto(path);
    const reading = threadOf(member);
    const writing = threadOf(owner);
    await expect(reading.loadMore).toBeAttached();
    await writing.composer.fill(`${name} live`);
    await writing.send.click();
    await expect(reading.pill).toHaveText(ONE_NEW_REPLY);

    for (const width of [1280, 375]) {
      await member.setViewportSize({ width, height: 720 });
      await reading.list.hover();
      await member.mouse.wheel(0, 20_000);
      // At the end of what is loaded the whole of one is above the other.
      await expect
        .poll(async () => {
          const [above, below] = await Promise.all([
            reading.loadMore.boundingBox(),
            reading.pill.boundingBox(),
          ]);
          return above && below ? below.y - (above.y + above.height) : -1;
        })
        .toBeGreaterThanOrEqual(0);
    }

    const before = await reading.top();
    await reading.loadMore.click();
    await expect(reading.list.getByText(`${name} live`, { exact: true })).toBeAttached();
    expect(await reading.top()).toBeLessThanOrEqual(before);
  });
});

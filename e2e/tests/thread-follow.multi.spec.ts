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

/** A thread of the member's own whose replies do not fit the panel; answers its root's id. */
async function createTallThread(request: APIRequestContext, name: string): Promise<string> {
  await resetMessageSendQuota();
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
  const rootId = await post(messages, `${name} root`);
  for (let reply = 1; reply <= 4; reply += 1) {
    const lines = Array.from({ length: 12 }, (_, line) => `line ${String(line + 1)}`);
    await post(
      `${messages}/${rootId}/replies`,
      [...lines, `${name} filler ${String(reply)}`].join('\n\n'),
    );
  }
  return rootId;
}

function threadOf(page: Page) {
  const panel = page.getByRole('complementary', { name: t('chat.thread.label') });
  const list = panel.getByRole('log');
  return {
    list,
    composer: panel.getByPlaceholder(t('chat.thread.placeholder')),
    send: panel.getByRole('button', { name: t('chat.composer.send') }),
    pill: panel.getByRole('button', { name: /^\d+ new repl(y|ies)$/ }),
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
    const rootId = await createTallThread(request, name);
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

      await expect(reading.pill).toHaveText('1 new reply');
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
});

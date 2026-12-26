import { expect, test } from '@playwright/test';
import {
  messageRow,
  openOwnerApi,
  PROJECT_KEY,
  sendMessage,
  uniqueId,
} from '../support/channel-scenario.js';
import { openOnDistinctInstances, type BoundBrowser } from '../support/instances.js';
import { loginAsSeedUser } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';
import { watchReconnects } from '../support/socket.js';
import { assignTask, boardCard, createTaskFromMessage, openBoard } from '../support/tasks.js';

// Demo 2 (UL-335), on the two-api stand (`pnpm e2e:multi`): a bug reported in a channel becomes a
// task, and its card appears on the board the member already has open on the other replica.
//
// The board does not listen to `task:created`. The card arrives with the `task:updated` that the
// assignment sends, so the member's board is opened before the task is created and assigned.
//
// It runs in the seed project `DEV` of workspace `dev`, where both seed users are members, so it
// needs no project setup of its own. The channel is the test's own and public, so both seed users read
// it; it is made over the api, as its creation is demo 1's subject.

test.describe('demo 2 on two api instances', () => {
  let browsers: BoundBrowser[] = [];

  test.afterEach(async () => {
    await Promise.all(browsers.map(({ context }) => context.close()));
    browsers = [];
  });

  test('from a bug message to a card on the other member’s board', async ({
    browser,
    baseURL,
    locale,
  }) => {
    browsers = await openOnDistinctInstances(browser, 2, { baseURL, locale });
    const [ownerBrowser, memberBrowser] = browsers as [BoundBrowser, BoundBrowser];
    const owner = ownerBrowser.page;
    const member = memberBrowser.page;
    expect(ownerBrowser.instanceId).not.toBe(memberBrowser.instanceId);

    await loginAsSeedUser(owner, seedUsers.owner);
    await loginAsSeedUser(member, seedUsers.member);

    const api = await openOwnerApi(baseURL!);
    const channel = await api.createChannel('PUBLIC');
    await api.dispose();

    const bug = `bug ${uniqueId()}`;
    let taskKey = '';
    let messageId = '';
    let memberReconnects = () => 0;

    await test.step('the member opens the board and stays there', async () => {
      await openBoard(member, seedWorkspace.slug, PROJECT_KEY);
      memberReconnects = watchReconnects(member);
    });

    await test.step('the owner reports a bug in a channel', async () => {
      await owner.goto(channel.path);
      await expect(owner.getByRole('heading', { name: channel.name, level: 1 })).toBeVisible();
      messageId = await sendMessage(owner, bug);
    });

    await test.step('the owner creates a task from the message', async () => {
      taskKey = await createTaskFromMessage(owner, bug);
    });

    await test.step('the owner assigns the member on the task card', async () => {
      await owner.getByRole('link', { name: bug }).click();
      await expect(owner.getByRole('article', { name: taskKey, exact: true })).toBeVisible();
      await assignTask(owner, seedUsers.member.name);
    });

    const card = boardCard(member, taskKey);

    await test.step('the member sees the card on the board without a reload', async () => {
      await expect(card).toBeVisible();
      await expect(card).toContainText(bug);
      await expect(card).toContainText(seedUsers.member.name);
      // Checked after the card: a reconnect that could have brought it in is counted by now.
      expect(
        memberReconnects(),
        'the member’s socket reconnected after the board was opened, and the catch-up reads the ' +
          'board again: the card does not prove that `task:updated` arrived',
      ).toBe(0);
    });

    await test.step('the member opens the card and sees the source message', async () => {
      await card.click();
      const source = member.getByRole('region', { name: t('task.source.title'), exact: true });
      await expect(source.getByText(bug, { exact: true })).toBeVisible();
      await source.getByRole('link', { name: t('task.source.open') }).click();
      await expect(member).toHaveURL(
        (url) => url.pathname === channel.path && url.searchParams.get('message') === messageId,
      );
      // The row, not the text: the task plaque under the message repeats it as the task's title.
      await expect(messageRow(member, bug)).toBeVisible();
    });
  });
});

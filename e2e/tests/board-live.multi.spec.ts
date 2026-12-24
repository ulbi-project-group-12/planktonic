import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { openOnDistinctInstances, type BoundBrowser } from '../support/instances.js';
import { loginAsSeedUser } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';

// UL-299 on the two-api stand (`pnpm e2e:multi`): the owner drags a card to another column, and it
// moves on the board the member has open in a browser bound to the other api replica.

const PROJECT_PATH = `/workspaces/${seedWorkspace.slug}/projects/DEV`;

/**
 * Resolves once the page's socket is accepted: an event sent before that is not for this page. The
 * server's «connect» packet of Socket.IO comes over the transport in use at that moment.
 */
async function socketConnected(page: Page): Promise<void> {
  const isConnect = (packet: string) => packet.includes('40{"sid"');
  await Promise.any([
    page.waitForResponse(
      async (response) =>
        response.url().includes('/socket.io/') && isConnect(await response.text().catch(() => '')),
    ),
    page.waitForEvent('websocket').then((socket) =>
      socket.waitForEvent('framereceived', {
        predicate: ({ payload }) => isConnect(payload.toString()),
      }),
    ),
  ]);
}

function cardIn(page: Page, column: string, title: string) {
  return page.getByRole('region', { name: column, exact: true }).getByRole('link', { name: title });
}

test.describe('the live board on two api instances', () => {
  let browsers: BoundBrowser[] = [];

  test.afterEach(async () => {
    await Promise.all(browsers.map(({ context }) => context.close()));
    browsers = [];
  });

  test('a card moved by one member moves on the open board of another', async ({
    browser,
    baseURL,
    locale,
  }) => {
    browsers = await openOnDistinctInstances(browser, 2, { baseURL, locale });
    const [{ page: owner }, { page: member }] = browsers as [BoundBrowser, BoundBrowser];
    await loginAsSeedUser(owner, seedUsers.owner);
    await loginAsSeedUser(member, seedUsers.member);

    const title = `Live card ${randomUUID().slice(0, 8)}`;
    await owner.goto(`${PROJECT_PATH}/tasks`);
    await owner.getByRole('button', { name: t('task.create.open') }).click();
    const dialog = owner.getByRole('dialog', { name: t('task.create.title') });
    await dialog.getByLabel(t('task.form.title')).fill(title);
    await dialog.getByRole('button', { name: t('task.create.submit') }).click();
    await expect(dialog).toBeHidden();

    const todo = t('task.status.todo');
    const inProgress = t('task.status.inProgress');
    const connected = socketConnected(member);
    await member.goto(`${PROJECT_PATH}/board`);
    await connected;
    await expect(cardIn(member, todo, title)).toBeVisible();

    await owner.goto(`${PROJECT_PATH}/board`);
    await cardIn(owner, todo, title).dragTo(
      owner.getByRole('region', { name: inProgress, exact: true }),
    );

    await expect(cardIn(owner, inProgress, title)).toBeVisible();
    await expect(cardIn(member, inProgress, title)).toBeVisible();
    await expect(cardIn(member, todo, title)).toHaveCount(0);
  });
});

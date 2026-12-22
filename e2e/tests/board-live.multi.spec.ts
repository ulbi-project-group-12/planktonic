import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { openOnDistinctInstances, type BoundBrowser } from '../support/instances.js';
import { loginAsSeedUser } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';

// UL-299 on the two-api stand (`pnpm e2e:multi`): the owner drags a card to another column, and it
// moves on the board the member has open in a browser bound to the other api replica. UL-297: the
// place between two cards is kept.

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

/** From the task list: a new task lands at the end of «To do». */
async function createTask(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: t('task.create.open') }).click();
  const dialog = page.getByRole('dialog', { name: t('task.create.title') });
  await dialog.getByLabel(t('task.form.title')).fill(title);
  await dialog.getByRole('button', { name: t('task.create.submit') }).click();
  await expect(dialog).toBeHidden();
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
    await createTask(owner, title);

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

  test('a card dropped between two cards stays there after a reload (UL-297)', async ({
    browser,
    baseURL,
    locale,
  }) => {
    browsers = await openOnDistinctInstances(browser, 1, { baseURL, locale });
    const [{ page }] = browsers as [BoundBrowser];
    await loginAsSeedUser(page, seedUsers.owner);

    const run = randomUUID().slice(0, 8);
    const titles = ['first', 'second', 'third'].map((name) => `Order ${run} ${name}`);
    const [first, second, third] = titles as [string, string, string];
    await page.goto(`${PROJECT_PATH}/tasks`);
    for (const title of titles) await createTask(page, title);

    const todo = t('task.status.todo');
    const shown = page.getByRole('region', { name: todo, exact: true }).getByRole('link', {
      name: `Order ${run}`,
    });
    await page.goto(`${PROJECT_PATH}/board`);
    await expect(shown).toContainText(titles);

    // Onto the upper half of the second card: between the first and the second.
    const answered = page.waitForResponse((response) => response.url().endsWith('/move'));
    // Held by hand, to look at the line that shows the place.
    await cardIn(page, todo, third).hover();
    await page.mouse.down();
    const target = cardIn(page, todo, second);
    await target.hover({ position: { x: 20, y: 8 } });
    await target.hover({ position: { x: 24, y: 8 } });
    await expect(page.locator('[data-drop-edge="top"]')).not.toHaveCSS(
      'background-color',
      'rgba(0, 0, 0, 0)',
    );
    await page.mouse.up();
    expect((await answered).ok()).toBe(true);
    await expect(shown).toContainText([first, third, second]);

    await page.reload();
    await expect(shown).toContainText([first, third, second]);
  });
});

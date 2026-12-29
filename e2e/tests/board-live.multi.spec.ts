import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { openOnDistinctInstances, type BoundBrowser } from '../support/instances.js';
import { loginAsSeedUser } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';
import { socketConnected } from '../support/socket.js';

// UL-299 on the two-api stand (`pnpm e2e:multi`): the owner drags a card to another column, and it
// moves on the board the member has open in a browser bound to the other api replica. UL-297: the
// place between two cards is kept.

const PROJECT_PATH = `/workspaces/${seedWorkspace.slug}/projects/DEV`;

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

  test('a dropped card stands in its new place before the server answers (UL-298)', async ({
    browser,
    baseURL,
    locale,
  }) => {
    browsers = await openOnDistinctInstances(browser, 1, { baseURL, locale });
    const [{ page }] = browsers as [BoundBrowser];
    await loginAsSeedUser(page, seedUsers.owner);
    const title = `Quick card ${randomUUID().slice(0, 8)}`;
    await page.goto(`${PROJECT_PATH}/tasks`);
    await createTask(page, title);
    await page.goto(`${PROJECT_PATH}/board`);

    // The first try is held and then cut off, the second one reaches the server.
    let cutOff: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      cutOff = resolve;
    });
    await page.route(
      '**/move',
      async (route) => {
        await held;
        await route.abort();
      },
      { times: 1 },
    );
    const todo = t('task.status.todo');
    const inProgress = t('task.status.inProgress');
    await cardIn(page, todo, title).dragTo(
      page.getByRole('region', { name: inProgress, exact: true }),
    );
    await expect(cardIn(page, inProgress, title)).toHaveAttribute('aria-busy', 'true');

    cutOff();
    await expect(cardIn(page, todo, title)).toBeVisible();
    const answered = page.waitForResponse((response) => response.url().endsWith('/move'));
    await page
      .getByRole('alert')
      .getByRole('button', { name: t('common.actions.retry') })
      .click();
    expect((await answered).ok()).toBe(true);
    await page.reload();
    await expect(cardIn(page, inProgress, title)).toBeVisible();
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
    // Tall enough for the whole «To do» column: the drags below must not scroll it.
    await page.setViewportSize({ width: 1280, height: 4000 });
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

    // In the gap under the column header: the start of the column, above every older card.
    const todoCards = page.getByRole('region', { name: todo, exact: true }).getByRole('link');
    const toStart = page.waitForResponse((response) => response.url().endsWith('/move'));
    await cardIn(page, todo, second).hover();
    await page.mouse.down();
    const top = await todoCards.first().boundingBox();
    if (!top) throw new Error('the first card is not on the screen');
    await page.mouse.move(top.x + 20, top.y - 10, { steps: 5 });
    await page.mouse.move(top.x + 24, top.y - 10);
    await expect(page.locator('[data-drop-edge="top"]')).toBeVisible();
    await page.mouse.up();
    expect((await toStart).ok()).toBe(true);
    await expect(todoCards.first()).toContainText(second);
  });
});

import { randomUUID } from 'node:crypto';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';

/** The project apps/api/prisma/seed.ts creates; both seed users are its members. */
const PROJECT_KEY = 'DEV';
const TASKS_PATH = `/workspaces/${seedWorkspace.slug}/projects/${PROJECT_KEY}/tasks`;
const TASK_URL = new RegExp(`${TASKS_PATH}/(${PROJECT_KEY}-[1-9]\\d*)$`);

/**
 * UL-276: a task created in the project list opens by its key, survives a reload of the deep link,
 * and the browser's back button returns to the list. A key nobody took shows «task not found».
 */
test('opens a task card by its key from the project task list', async ({ page }) => {
  const title = `E2E task ${randomUUID().slice(0, 8)}`;
  const description = `Opened by key ${randomUUID().slice(0, 8)}`;

  await page.goto(TASKS_PATH);
  await page.getByRole('button', { name: t('task.create.open') }).click();
  const dialog = page.getByRole('dialog', { name: t('task.create.title') });
  await dialog.getByLabel(t('task.form.title')).fill(title);
  await dialog.getByLabel(t('task.form.description')).fill(description);
  await dialog.getByRole('button', { name: t('task.create.submit') }).click();
  await expect(dialog).toBeHidden();

  const row = page.getByRole('row').filter({ hasText: title });
  await row.getByRole('link').click();
  await expect(page).toHaveURL(TASK_URL);
  const taskKey = TASK_URL.exec(new URL(page.url()).pathname)![1]!;

  const card = page.getByRole('article', { name: taskKey });
  await expect(card.getByRole('heading', { level: 1, name: title })).toBeVisible();
  await expect(card.getByText(description)).toBeVisible();
  await expect(card.getByText(seedUsers.member.name)).toBeVisible();
  await expect(card.getByText(t('task.status.todo'))).toBeVisible();

  // The address alone is enough: a reload reads the card again from the deep link.
  await page.reload();
  await expect(card.getByRole('heading', { level: 1, name: title })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${TASKS_PATH}$`));
  await expect(page.getByRole('row').filter({ hasText: title })).toBeVisible();

  await page.goto(`${TASKS_PATH}/${PROJECT_KEY}-999999`);
  await expect(page.getByRole('heading', { name: t('task.view.notFound') })).toBeVisible();
  await page.getByRole('link', { name: t('task.view.backToTasks') }).click();
  await expect(page).toHaveURL(new RegExp(`${TASKS_PATH}$`));
});

/**
 * UL-304: the mark of a blocked card has a hidden absolute text. In the last column of a narrow
 * board it must stay inside the board's own scroll, not widen the page.
 */
test('a blocked card does not stretch the board page', async ({ page }) => {
  const title = `E2E blocked ${randomUUID().slice(0, 8)}`;
  const reason = `Waiting ${randomUUID().slice(0, 8)}`;

  await page.goto(TASKS_PATH);
  await page.getByRole('button', { name: t('task.create.open') }).click();
  const dialog = page.getByRole('dialog', { name: t('task.create.title') });
  await dialog.getByLabel(t('task.form.title')).fill(title);
  await dialog.getByRole('button', { name: t('task.create.submit') }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('row').filter({ hasText: title }).getByRole('link').click();
  await expect(page).toHaveURL(TASK_URL);

  await page.getByRole('button', { name: t('task.view.status') }).click();
  await page.getByRole('option', { name: t('task.status.done') }).click();
  // The new value first: the button is still enabled in the moment before the save starts, and
  // the «Saving…» line must be gone before anything is measured.
  const status = page.getByRole('button', { name: t('task.view.status') });
  await expect(status).toContainText(t('task.status.done'));
  await expect(status).toBeEnabled();

  // Blocked or not, the block keeps its height: what follows it must not move.
  const description = page.getByRole('heading', { name: t('task.view.description') });
  const top = async () => (await description.boundingBox())?.y;
  const free = await top();

  await page.getByRole('button', { name: t('task.blocked.action') }).click();
  const blocking = page.getByRole('dialog', { name: t('task.blocked.action') });
  await blocking.getByRole('textbox').fill(reason);
  await blocking.getByRole('button', { name: t('task.blocked.submit') }).click();
  await expect(page.getByRole('button', { name: t('task.blocked.unblock') })).toBeEnabled();
  await expect.poll(top).toBe(free);

  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(`/workspaces/${seedWorkspace.slug}/projects/${PROJECT_KEY}/board`);
  await expect(page.getByTitle(reason)).toBeAttached();
  // A string: the e2e project is typed for Node, without the DOM.
  const overflow = await page.evaluate<number>(
    'document.documentElement.scrollWidth - document.documentElement.clientWidth',
  );
  expect(overflow).toBe(0);
});

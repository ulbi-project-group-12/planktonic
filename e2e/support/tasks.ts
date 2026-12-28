import type { Page } from '@playwright/test';
import { chooseMessageAction, messageRow } from './channel-scenario.js';
import { t } from './messages.js';
import { socketConnected } from './socket.js';
import { expect } from './test.js';

/**
 * Creates a task from a message of the open channel, keeping what the dialog prefills: the first
 * line as the title and the channel's project. Returns the key that the plaque under the message
 * shows.
 */
export async function createTaskFromMessage(page: Page, messageText: string): Promise<string> {
  await chooseMessageAction(page, messageText, t('task.fromMessage.action'));
  const dialog = page.getByRole('dialog', { name: t('task.fromMessage.title') });
  await dialog.getByRole('button', { name: t('task.create.submit'), exact: true }).click();
  await expect(dialog).toBeHidden();
  const plaque = messageRow(page, messageText).getByRole('link', { name: messageText });
  await expect(plaque).toBeVisible();
  return plaque.getByText(/^[A-Z][A-Z0-9]*-\d+$/).innerText();
}

/** Picks the assignee on the open task card and expects the api to store the choice. */
export async function assignTask(page: Page, name: string): Promise<void> {
  const field = page.getByRole('button', { name: t('task.view.assignee'), exact: true });
  await field.click();
  const [response] = await Promise.all([
    page.waitForResponse(
      (answer) =>
        answer.request().method() === 'PATCH' &&
        /\/tasks\/[^/]+$/.test(new URL(answer.url()).pathname) &&
        // A 401 is the client renewing its token before it saves again.
        answer.status() !== 401,
    ),
    page.getByRole('option', { name, exact: true }).click(),
  ]);
  expect(response.status(), 'the answer to the assignment').toBe(200);
  await expect(field).toContainText(name);
}

/** Opens the board of a project and waits until it is loaded and gets live events. */
export async function openBoard(
  page: Page,
  workspaceSlug: string,
  projectKey: string,
): Promise<void> {
  const connected = socketConnected(page);
  await page.goto(`/workspaces/${workspaceSlug}/projects/${projectKey}/board`);
  await connected;
  await expect(
    page.getByRole('region', { name: t('task.board.label'), exact: true }),
  ).toBeVisible();
}

/** The card of this task on the open board. */
export function boardCard(page: Page, taskKey: string) {
  return page
    .getByRole('region', { name: t('task.board.label'), exact: true })
    .getByRole('link')
    .filter({ has: page.getByText(taskKey, { exact: true }) });
}

import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import {
  chooseMessageAction,
  messageRow,
  openOwnerApi,
  PROJECT_KEY,
  uniqueId,
} from '../support/channel-scenario.js';
import { loginAsSeedUser, signOut, submitPasswordLogin, userMenu } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';

/**
 * UL-410: tasks from the assistant's drafts are created one after another. A sign-out in another tab
 * stops the queue, and the next person in the tab finds nothing of it.
 */

// The subject is signing in and out, so the test starts as a guest and leaves the saved session alone.
test.use({ storageState: { cookies: [], origins: [] } });

const TASKS = `/api/workspaces/${seedWorkspace.slug}/projects/${PROJECT_KEY}/tasks`;

/** The stand has no AI provider: every request for drafts is answered here with the next list. */
async function answerDrafts(page: Page, lists: string[][]): Promise<{ asked: () => number }> {
  const answers = new Map<string, unknown>();
  await page.route(
    (url) => url.pathname.startsWith('/api/ai/requests'),
    async (route) => {
      const request = route.request();
      if (request.method() !== 'POST') {
        const id = new URL(request.url()).pathname.split('/').at(-1) ?? '';
        return route.fulfill({ json: answers.get(id) });
      }
      const titles = lists[answers.size] ?? [];
      const id = randomUUID();
      const { scope } = request.postDataJSON() as { scope: unknown };
      const now = new Date().toISOString();
      const answer = {
        id,
        kind: 'TASKS',
        scope,
        question: null,
        status: 'DONE',
        position: null,
        result: {
          text: 'Tasks',
          sufficient: true,
          citations: [],
          taskDrafts: titles.map((title) => ({ title, description: '', assigneeId: null })),
        },
        error: null,
        createdAt: now,
        finishedAt: now,
      };
      answers.set(id, answer);
      return route.fulfill({ status: 201, json: answer });
    },
  );
  return { asked: () => answers.size };
}

/** Opens the thread of `root` and its window with the drafts. */
async function openDrafts(page: Page, root: string) {
  await expect(messageRow(page, root)).toBeVisible();
  await chooseMessageAction(page, root, t('chat.feed.replyInThreadAction'));
  await page
    .getByRole('complementary', { name: t('chat.thread.label') })
    .getByRole('button', { name: t('task.aiDrafts.open') })
    .click();
  const dialog = page.getByRole('dialog', { name: t('task.aiDrafts.title') });
  const row = (number: number) =>
    dialog.getByRole('group', {
      name: t('task.aiDrafts.row', { number: String(number) }),
      exact: true,
    });
  await expect(row(1)).toBeVisible();
  return { dialog, row };
}

test('a sign-out in another tab stops the tasks being created and leaves no drafts', async ({
  page,
  context,
  baseURL,
}) => {
  const { member, owner } = seedUsers;
  const id = uniqueId();
  const root = `root ${id}`;
  const api = await openOwnerApi(baseURL!);
  try {
    const channel = await api.createChannel('PUBLIC');
    await api.send(channel.id, root);
    const drafts = await answerDrafts(page, [[`first ${id}`, `second ${id}`], [`own ${id}`]]);

    // The first task waits for its answer. It never reaches the api, so the project stays as it is.
    let answer: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const sent: string[] = [];
    await page.route(
      (url) => url.pathname.startsWith(TASKS),
      async (route) => {
        const request = route.request();
        if (request.method() === 'GET') return route.fallback();
        sent.push(`${request.method()} ${request.postData() ?? ''}`);
        await released;
        return route.fulfill({
          status: 201,
          json: { key: `${PROJECT_KEY}-999999`, title: `first ${id}`, status: 'TODO', version: 1 },
        });
      },
    );

    await loginAsSeedUser(page, member);
    await page.goto(channel.path);
    const { dialog, row } = await openDrafts(page, root);
    await expect(row(2)).toBeVisible();
    await dialog.getByRole('button', { name: t('task.aiDrafts.submit'), exact: true }).click();
    await expect.poll(() => sent.length).toBe(1);

    const neighbour = await context.newPage();
    await neighbour.goto('/workspaces');
    await signOut(neighbour, member.name);

    // The first tab leaves by itself, and only then gets the answer.
    await expect(page).toHaveURL(/\/login(?:\?|$)/);
    await expect(
      page.getByRole('heading', { name: t('auth.login.title'), level: 1 }),
    ).toBeVisible();
    const late = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && new URL(response.url()).pathname === TASKS,
    );
    answer();
    await (await late).finished();

    // The next person comes to the same thread without a reload: what the tab kept would show now.
    await submitPasswordLogin(page, owner);
    await expect(userMenu(page, owner.name)).toBeVisible();
    await page.getByRole('link', { name: new RegExp(seedWorkspace.name) }).click();
    await page
      .getByRole('navigation', { name: t('channel.sidebar.label') })
      .getByRole('link', { name: channel.name })
      .click();
    const own = await openDrafts(page, root);
    await expect(own.row(2)).toHaveCount(0);
    await expect(own.row(1).getByLabel(t('task.form.title'), { exact: true })).toHaveValue(
      `own ${id}`,
    );
    expect(drafts.asked()).toBe(2);
    expect(sent).toHaveLength(1);
    // A toast stays for 15 seconds: one about the other person's tasks would still be here.
    await expect(page.getByText(`${PROJECT_KEY}-999999`)).toHaveCount(0);
    await expect(page.getByText(t('task.aiDrafts.stopped', { created: '1' }))).toHaveCount(0);
  } finally {
    await api.dispose();
  }
});

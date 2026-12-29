import { randomInt, randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Page,
  test,
} from '@playwright/test';
import {
  nextSecond,
  pullRequestDelivery,
} from '../../apps/api/test/fixtures/github-webhooks/scenario.js';
import type { SignedDelivery } from '../../apps/api/test/fixtures/github-webhooks/send.js';
import { runApiScript } from '../support/api-script.js';
import { feed, messageRow, sendMessage, uniqueId } from '../support/channel-scenario.js';
import { confirmEmail, registerFreshUser } from '../support/fresh-user.js';
import { loginAsSeedUser, submitPasswordLogin, userMenu } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers } from '../support/seed-users.js';
import { watchReconnects } from '../support/socket.js';
import { createStandupProject, STANDUP_PROJECT_KEY } from '../support/standup-scenario.js';
import { boardCard, createTaskFromMessage, openBoard } from '../support/tasks.js';

// Demo 2, the GitHub half (UL-336): a pull request that names a task made from a message is opened
// and merged, and the channel, the board and the task card follow. Crossing api instances is
// demo-2.multi.spec.ts's subject.
//
// The deliveries are signed fixtures, and the repository is connected by an api script: the stand
// has no GitHub (README.md).

// Two people sign in here, each in a browser of their own; the saved session stays alone.
test.use({ storageState: { cookies: [], origins: [] } });

let other: BrowserContext | undefined;

test.afterEach(async () => {
  await other?.close();
  other = undefined;
});

/** Posts to the api itself, as GitHub does, not through the web server. */
async function deliver(
  request: APIRequestContext,
  { headers, body }: SignedDelivery,
  expected: 200 | 202,
): Promise<void> {
  const url = `http://127.0.0.1:${process.env.E2E_API_PORT ?? '3101'}/api/github/webhooks`;
  const response = await request.post(url, { headers, data: body });
  expect(response.status(), await response.text()).toBe(expected);
}

const column = (page: Page, status: 'todo' | 'review' | 'done') =>
  page
    .getByRole('region', { name: t('task.board.label'), exact: true })
    .getByRole('region', { name: t(`task.status.${status}`), exact: true });

test('a pull request moves the task of a message to review and done', async ({
  page: owner,
  request,
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  const secret = process.env.GITHUB_APP_WEBHOOK_SECRET;
  if (!secret) throw new Error('GITHUB_APP_WEBHOOK_SECRET is not set: run `pnpm e2e`');

  // A workspace and project of the run's own: the repository is connected to nothing shared.
  const colleague = await registerFreshUser(request, 'git');
  await confirmEmail(request, colleague.email);
  const project = await createStandupProject(request, colleague);
  const channelPath = `/workspaces/${project.slug}/channels/${project.channelId}`;

  other = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    locale: testInfo.project.use.locale,
    storageState: { cookies: [], origins: [] },
  });
  const member = await other.newPage();
  await loginAsSeedUser(owner, seedUsers.owner);
  await member.goto('/login');
  await submitPasswordLogin(member, colleague);
  await expect(userMenu(member, colleague.name)).toBeVisible();

  const bug = `bug ${uniqueId()}`;
  let messageId = '';
  let taskKey = '';
  await test.step('the owner reports a bug and creates a task from the message', async () => {
    await owner.goto(channelPath);
    await expect(owner.getByRole('heading', { name: project.channelName, level: 1 })).toBeVisible();
    messageId = await sendMessage(owner, bug);
    taskKey = await createTaskFromMessage(owner, bug);
  });

  let memberReconnects = () => 0;
  await test.step('the member opens the board and stays there', async () => {
    await openBoard(member, project.slug, STANDUP_PROJECT_KEY);
    memberReconnects = watchReconnects(member);
    await expect(column(member, 'todo').getByText(taskKey, { exact: true })).toBeVisible();
  });

  const run = {
    repoId: randomInt(1_000_000_000, 100_000_000_000),
    number: randomInt(1, 1_000_000),
    pullRequestId: randomInt(1_000_000_000, 100_000_000_000),
    title: `${taskKey} fix the bug`,
  };
  runApiScript('prisma/e2e-connect-repo.ts', project.channelId, String(run.repoId));

  // After the connection: nothing older than it moves a task.
  const openedAt = nextSecond(Date.now());
  const opened = pullRequestDelivery(
    run,
    { step: 'opened', openedAt, at: openedAt, deliveryId: randomUUID() },
    secret,
  );
  const announced = feed(owner).getByRole('group', {
    name: t('chat.pullRequest.cardName', { number: String(run.number) }),
    exact: true,
  });

  await test.step('the opened pull request shows in the channel and in Review', async () => {
    await deliver(request, opened, 202);
    await expect(announced).toContainText(run.title);
    await expect(announced).toContainText(t('chat.pullRequest.state.OPEN'));
    await expect(column(member, 'review').getByText(taskKey, { exact: true })).toBeVisible();
  });

  await test.step('the same delivery again is taken as a redelivery', async () => {
    // 200, not 202: nothing was queued. The count below is read after a later event.
    await deliver(request, opened, 200);
  });

  await test.step('the merge finishes the task, and there is still one message', async () => {
    const mergedAt = nextSecond(Math.max(Date.now(), openedAt.getTime()));
    const merged = pullRequestDelivery(
      run,
      { step: 'merged', openedAt, at: mergedAt, deliveryId: randomUUID() },
      secret,
    );
    await deliver(request, merged, 202);
    await expect(column(member, 'done').getByText(taskKey, { exact: true })).toBeVisible();
    await expect(announced).toContainText(t('chat.pullRequest.state.MERGED'));
    await expect(announced).toHaveCount(1);
    expect(
      memberReconnects(),
      'the member’s socket reconnected, and the catch-up reads the board again: the moves do ' +
        'not prove that the live events arrived',
    ).toBe(0);
  });

  await test.step('the task card shows both moves and the pull request', async () => {
    await boardCard(member, taskKey).click();
    await expect(member.getByRole('article', { name: taskKey, exact: true })).toBeVisible();

    const link = member.getByRole('link', {
      name: t('task.history.pullRequest', { number: String(run.number), title: run.title }),
      exact: true,
    });
    // Newest first.
    const moves = member
      .getByRole('list', { name: t('task.history.title'), exact: true })
      .getByRole('listitem')
      .filter({ has: link });
    await expect(moves).toHaveCount(2);
    for (const group of await moves.all()) {
      await expect(group).toContainText(t('task.history.actor.github'));
    }
    const change = (from: 'todo' | 'review', to: 'review' | 'done') =>
      new RegExp(`${t(`task.status.${from}`)}.*${t(`task.status.${to}`)}`);
    await expect(moves.nth(0).getByRole('listitem')).toHaveText(change('review', 'done'));
    await expect(moves.nth(1).getByRole('listitem')).toHaveText(change('todo', 'review'));

    const block = member.getByRole('region', { name: t('task.pullRequests.title'), exact: true });
    const card = block.getByRole('group', {
      name: t('chat.pullRequest.cardName', { number: String(run.number) }),
      exact: true,
    });
    await expect(card).toContainText(t('chat.pullRequest.state.MERGED'));
  });

  await test.step('the card leads back to the first message', async () => {
    const source = member.getByRole('region', { name: t('task.source.title'), exact: true });
    await expect(source.getByText(bug, { exact: true })).toBeVisible();
    await source.getByRole('link', { name: t('task.source.open') }).click();
    await expect(member).toHaveURL(
      (url) => url.pathname === channelPath && url.searchParams.get('message') === messageId,
    );
    await expect(messageRow(member, bug)).toBeVisible();
  });
});

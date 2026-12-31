import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import {
  chooseChannelAction,
  messageRow,
  openOwnerApi,
  openSeedUserApi,
  sendMessage,
} from '../support/channel-scenario.js';
import { loginAsSeedUser, submitPasswordLogin } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';

/**
 * UL-808: an unsent message is kept in the browser's storage, which all its tabs share. A tab where
 * another user signed in must not delete what a tab that is still open has there, nor show it.
 */

const CHANNEL_ID = '00000000-0000-7000-8000-000000000001';
const CHANNEL_PATH = `/workspaces/${seedWorkspace.slug}/channels/${CHANNEL_ID}`;
const MESSAGES_PATH = `/api/channels/${CHANNEL_ID}/messages`;

// The subject is signing in, so the test starts as a guest and leaves the saved session alone.
test.use({ storageState: { cookies: [], origins: [] } });

test('an unsent message of an open tab survives another user opening the channel in a neighbour tab', async ({
  page,
  context,
}) => {
  const { member, owner } = seedUsers;
  const body = `ul808-${randomUUID()}`;
  await loginAsSeedUser(page, member);
  await page.goto(CHANNEL_PATH);
  const composer = page.getByLabel(t('chat.composer.label'), { exact: true });
  await expect(composer).toBeEditable();

  // Nothing this tab sends reaches the server.
  await page.route(`**${MESSAGES_PATH}`, (route) =>
    route.request().method() === 'POST' ? route.abort('connectionrefused') : route.fallback(),
  );
  await composer.fill(body);
  await page.getByRole('button', { name: t('chat.composer.send') }).click();
  const unsent = page.getByRole('article').filter({ hasText: body });
  await expect(unsent.getByRole('button', { name: t('common.actions.retry') })).toBeVisible();

  const neighbour = await context.newPage();
  await loginAsSeedUser(neighbour, owner);
  await neighbour.goto(CHANNEL_PATH);
  const neighbourComposer = neighbour.getByLabel(t('chat.composer.label'), { exact: true });
  await expect(neighbourComposer).toBeEditable();
  // This tab stores and confirms a message of its own: by then it has settled what it found there.
  const own = `ul808-${randomUUID()}`;
  await neighbourComposer.fill(own);
  await neighbour.getByRole('button', { name: t('chat.composer.send') }).click();
  await expect(neighbour.getByRole('article').filter({ hasText: own })).toBeVisible();
  await expect(neighbour.getByText(body)).toHaveCount(0);
  await neighbour.close();

  // The first tab loads again, for its own user: the message is back and can be sent.
  await page.unroute(`**${MESSAGES_PATH}`);
  await loginAsSeedUser(page, member);
  await page.goto(CHANNEL_PATH);
  const [stored] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === MESSAGES_PATH,
    ),
    unsent.getByRole('button', { name: t('common.actions.retry') }).click(),
  ]);
  expect(stored.ok()).toBe(true);
  await expect(unsent.getByText(t('chat.feed.sending'))).toHaveCount(0);
  await expect(unsent).toHaveCount(1);
  await expect(unsent.getByRole('button', { name: t('common.actions.retry') })).toHaveCount(0);
});

/** UL-837: a tab whose session ended stays open on the login page and shows its message no more. */
test('messages of two tabs whose session ended come back once after signing in in one of them', async ({
  page,
  context,
}) => {
  const { member } = seedUsers;
  await loginAsSeedUser(page, member);
  const neighbour = await context.newPage();
  const composerOf = (tab: Page) => tab.getByLabel(t('chat.composer.label'), { exact: true });
  for (const tab of [page, neighbour]) {
    await tab.goto(CHANNEL_PATH);
    await expect(composerOf(tab)).toBeEditable();
  }

  // The session is over: the api refuses the access token, and there is no refresh cookie.
  await context.route(`**${MESSAGES_PATH}`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    return route.fulfill({
      status: 401,
      json: { statusCode: 401, code: 'auth.unauthorized', message: 'Unauthorized' },
    });
  });
  await context.clearCookies({ name: 'refresh_token' });
  const sends = [page, neighbour].map((tab) => ({ tab, body: `ul837-${randomUUID()}` }));
  for (const { tab, body } of sends) {
    await composerOf(tab).fill(body);
    await tab.getByRole('button', { name: t('chat.composer.send') }).click();
    await expect(tab).toHaveURL(/\/login(?:\?|$)/);
  }
  await context.unroute(`**${MESSAGES_PATH}`);

  // No reload: the first tab stays open with its login form all the while.
  await submitPasswordLogin(neighbour, member);
  await expect(composerOf(neighbour)).toBeEditable();
  const retryName = t('common.actions.retry');
  for (const { body } of sends) {
    const row = neighbour.getByRole('article').filter({ hasText: body });
    await expect(row).toHaveCount(1);
    const [stored] = await Promise.all([
      neighbour.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === MESSAGES_PATH,
      ),
      row.getByRole('button', { name: retryName }).click(),
    ]);
    expect(stored.ok()).toBe(true);
    await expect(row.getByRole('button', { name: retryName })).toHaveCount(0);
  }

  // The first tab has nothing left to send: it shows both as ordinary messages.
  await submitPasswordLogin(page, member);
  await expect(composerOf(page)).toBeEditable();
  for (const tab of [page, neighbour]) {
    for (const { body } of sends) {
      const row = tab.getByRole('article').filter({ hasText: body });
      await expect(row).toHaveCount(1);
      await expect(row.getByRole('button', { name: retryName })).toHaveCount(0);
    }
  }
});

/**
 * UL-1021: a leave deletes what is unsent in the channel. After a new invitation neither the tab that
 * left nor another one brings it back.
 */
test('an unsent message is deleted with the channel that is left, in both tabs', async ({
  page,
  context,
  baseURL,
}) => {
  const { member } = seedUsers;
  const body = `ul1021-${randomUUID()}`;
  const ownerApi = await openOwnerApi(baseURL!);
  const memberApi = await openSeedUserApi(baseURL!, member);
  try {
    const memberId = await memberApi.userId();
    const channel = await ownerApi.createChannel('PRIVATE');
    const join = async () => {
      await memberApi.acceptInvite(channel.id, await ownerApi.createInvite(channel.id, memberId));
    };
    await join();
    await loginAsSeedUser(page, member);
    await page.goto(channel.path);
    const composer = page.getByLabel(t('chat.composer.label'), { exact: true });
    await expect(composer).toBeEditable();

    const messagesUrl = `**/api/channels/${channel.id}/messages`;
    await page.route(messagesUrl, (route) =>
      route.request().method() === 'POST' ? route.abort('connectionrefused') : route.fallback(),
    );
    await composer.fill(body);
    await page.getByRole('button', { name: t('chat.composer.send') }).click();
    const retry = { name: t('common.actions.retry') };
    await expect(messageRow(page, body).getByRole('button', retry)).toBeVisible();
    await page.unroute(messagesUrl);

    await chooseChannelAction(page, t('channel.leave.button'));
    const dialog = page.getByRole('dialog', { name: t('channel.leave.title') });
    await expect(dialog.getByText(t('channel.leave.unsentMessages', { count: '1' }))).toBeVisible();
    await dialog.getByRole('button', { name: t('channel.leave.confirm'), exact: true }).click();
    await expect(page).not.toHaveURL((url) => url.pathname === channel.path);

    await join();
    const neighbour = await context.newPage();
    for (const tab of [page, neighbour]) {
      await tab.goto(channel.path);
      // By the time a tab has stored and confirmed a message of its own, it has settled what it
      // found in the storage.
      await sendMessage(tab, `ul1021-${randomUUID()}`);
      await expect(messageRow(tab, body)).toHaveCount(0);
    }
  } finally {
    await Promise.all([ownerApi.dispose(), memberApi.dispose()]);
  }
});

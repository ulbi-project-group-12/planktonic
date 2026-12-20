import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginAsSeedUser } from '../support/login.js';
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

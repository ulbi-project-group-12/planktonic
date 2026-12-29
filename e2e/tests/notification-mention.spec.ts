import { type BrowserContext, expect, test } from '@playwright/test';
import {
  feed,
  messageRow,
  openOwnerApi,
  sendMessage,
  uniqueId,
} from '../support/channel-scenario.js';
import { confirmEmail, registerFreshUser } from '../support/fresh-user.js';
import { loginAsSeedUser, submitPasswordLogin, userMenu } from '../support/login.js';
import { t } from '../support/messages.js';
import { resetMessageSendQuota } from '../support/rate-limits.js';
import { seedUsers } from '../support/seed-users.js';
import { socketConnected, watchReconnects } from '../support/socket.js';
import { createStandupProject } from '../support/standup-scenario.js';

/**
 * UL-739: a mention goes all the way to the other person. Their badge grows without a reload while
 * they read another channel, and pressing the row in the notification center opens that message.
 *
 * The message is buried on both sides, further than a page of the feed (50) holds: a link that only
 * opened the channel would show its oldest or newest messages, not this one.
 */

const MESSAGES_AROUND = { before: 60, after: 55 };

// Both people sign in here, each in a browser of their own; the saved session stays alone.
test.use({ storageState: { cookies: [], origins: [] } });

test('a mention raises the badge live and its row opens the message', async ({
  page: owner,
  request,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(120_000);
  const colleague = await registerFreshUser(request, 'ntf');
  await confirmEmail(request, colleague.email);
  const project = await createStandupProject(request, colleague);
  const otherName = `other-${uniqueId()}`;
  const otherId = await project.createChannel(otherName);
  const channelPath = (id: string) => `/workspaces/${project.slug}/channels/${id}`;

  const api = await openOwnerApi(baseURL!);
  let context: BrowserContext | undefined;
  try {
    for (let index = 1; index <= MESSAGES_AROUND.before; index += 1) {
      await api.send(project.channelId, `before ${String(index)}`);
    }

    context = await browser.newContext({
      baseURL: testInfo.project.use.baseURL,
      locale: testInfo.project.use.locale,
      storageState: { cookies: [], origins: [] },
    });
    const reader = await context.newPage();
    await reader.goto('/login');
    await submitPasswordLogin(reader, colleague);
    await expect(userMenu(reader, colleague.name)).toBeVisible();

    const bell = (count: number) =>
      reader.getByRole('button', {
        name:
          count === 0
            ? t('layout.notifications.trigger')
            : t('layout.notifications.triggerUnread', { count: String(count) }),
        exact: true,
      });
    // Away from the page after the sign-in first: its own count and socket, still on their way,
    // would pass for those of the channel page below.
    await reader.goto('about:blank');
    // The bell has this name before its count arrives too, so the answer is waited for.
    const counted = reader.waitForResponse(
      (answer) =>
        new URL(answer.url()).pathname === '/api/notifications/unread-count' && answer.ok(),
    );
    const connected = socketConnected(reader);
    await reader.goto(channelPath(otherId));
    await connected;
    await counted;
    const reconnects = watchReconnects(reader);
    await expect(reader.getByRole('heading', { name: otherName, level: 1 })).toBeVisible();
    await expect(bell(0)).toBeVisible();

    await loginAsSeedUser(owner, seedUsers.owner);
    await owner.goto(channelPath(project.channelId));
    // Through the suggestion list: a name typed by hand mentions nobody.
    const composer = owner.getByLabel(t('chat.composer.label'), { exact: true });
    await composer.fill(`@${colleague.name}`);
    await owner
      .getByRole('listbox', { name: t('chat.composer.mentions.list') })
      .getByRole('option', { name: colleague.name, exact: true })
      .click();
    await expect(composer).toHaveValue(`@${colleague.name} `);
    const marker = `mention ${uniqueId()}`;
    // The messages before spent the owner's send limit.
    await resetMessageSendQuota();
    const messageId = await sendMessage(owner, `@${colleague.name} ${marker}`);

    // Nobody touches the reader's page: the worker writes the notification and the socket brings it.
    await expect(bell(1)).toBeVisible();
    // A new connection would read the count again, which hides a lost event.
    expect(reconnects(), 'reconnects of the reader before the badge moved').toBe(0);

    for (let index = 1; index <= MESSAGES_AROUND.after; index += 1) {
      await api.send(project.channelId, `after ${String(index)}`);
    }

    const rowText = t('layout.notifications.mention.inChannel', {
      name: seedUsers.owner.name,
      channel: project.channelName,
    });
    const row = reader
      .getByRole('list', { name: t('layout.notifications.title') })
      .getByRole('menuitem')
      .filter({ hasText: rowText });
    const unread = row.getByText(t('layout.notifications.unread'), { exact: true });
    await bell(1).click();
    await expect(unread).toHaveCount(1);
    await row.click();

    await expect(reader).toHaveURL(
      new RegExp(`${channelPath(project.channelId)}\\?message=${messageId}$`),
    );
    await expect(messageRow(reader, marker)).toBeInViewport();
    // The conversation goes on below it, and its end is not on screen.
    await expect(feed(reader).getByText('after 1', { exact: true })).toBeAttached();
    await expect(
      feed(reader).getByText(`after ${String(MESSAGES_AROUND.after)}`, { exact: true }),
    ).not.toBeInViewport();

    // Opening it read it: no badge, and the row is no longer unread.
    await expect(bell(0)).toBeVisible();
    await bell(0).click();
    await expect(row).toBeVisible();
    await expect(unread).toHaveCount(0);
  } finally {
    await context?.close();
    await api.dispose();
  }
});

import { request as playwrightRequest } from '@playwright/test';
import { openOwnerApi, uniqueId } from '../support/channel-scenario.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';

/**
 * UL-342: a mention of one member raises the unread badge on their bell without a reload and
 * without the notification center being opened. The member (saved session) sits on the workspace
 * page while the owner mentions them in a channel through the api. Nothing in the client rereads
 * the count on a timer, so a badge that moves within the timeout came through the socket.
 *
 * The harness never drops the database, so the seed member may already have unread rows from
 * earlier runs: the counts are read before the mentions and the move is what is asserted.
 */

/** The bell's accessible name; `t` does not expand the catalog's ICU plural. */
function bellName(count: number): string {
  if (count === 0) return t('layout.notifications.trigger');
  return t('layout.notifications.triggerUnread', { count: String(count) }).replace(
    /\{count, plural, one \{([^}]*)\} other \{([^}]*)\}\}/,
    (_match, one: string, other: string) => (count === 1 ? one : other).replace('#', String(count)),
  );
}

/** The member's api session: their user id for the mention token and their count before the test. */
async function memberState(baseURL: string): Promise<{ id: string; unreadCount: number }> {
  const api = await playwrightRequest.newContext({ baseURL });
  try {
    const login = await api.post('/api/auth/login', {
      data: { email: seedUsers.member.email, password: seedUsers.member.password },
    });
    expect(login.status()).toBe(200);
    const { accessToken } = (await login.json()) as { accessToken: string };
    const headers = { Authorization: `Bearer ${accessToken}` };
    const [me, count] = await Promise.all([
      api.get('/api/auth/me', { headers }),
      api.get('/api/notifications/unread-count', { headers }),
    ]);
    expect(me.status()).toBe(200);
    expect(count.status()).toBe(200);
    return {
      id: ((await me.json()) as { id: string }).id,
      unreadCount: ((await count.json()) as { unreadCount: number }).unreadCount,
    };
  } finally {
    await api.dispose();
  }
}

test('a mention raises the badge on the bell without a reload', async ({
  page: member,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const api = await openOwnerApi(baseURL!);
  try {
    const channel = await api.createChannel('PUBLIC');
    const before = await memberState(baseURL!);

    // The member watches a workspace page with the bell in its header; the center stays closed.
    await member.goto(`/workspaces/${seedWorkspace.slug}`);
    await expect(
      member.getByRole('button', { name: bellName(before.unreadCount), exact: true }),
    ).toBeVisible();

    const expectBadge = async (count: number) => {
      const bell = member.getByRole('button', { name: bellName(count), exact: true });
      await expect(bell).toBeVisible();
      await expect(bell.getByText(count > 99 ? '99+' : String(count))).toBeVisible();
    };

    await api.send(channel.id, `hello <@${before.id}> badge ${uniqueId()}`);
    await expectBadge(before.unreadCount + 1);

    // A second mention moves the count again, still with no interaction of the member.
    await api.send(channel.id, `again <@${before.id}> badge ${uniqueId()}`);
    await expectBadge(before.unreadCount + 2);
  } finally {
    await api.dispose();
  }
});

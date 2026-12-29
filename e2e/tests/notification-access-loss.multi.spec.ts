import { expect, request as playwrightRequest, test } from '@playwright/test';
import { openOwnerApi, uniqueId } from '../support/channel-scenario.js';
import { openOnDistinctInstances, type BoundBrowser } from '../support/instances.js';
import { loginAsSeedUser } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';

// UL-1043 on the two-api stand (`pnpm e2e:multi`): the owner removes the member from a private
// channel in a browser bound to one replica, while the member's already open notification center
// is bound to the other. Its mention row must lose the channel name and its link live, without a
// reload; nothing in the client rereads the list on a timer.

/** Text from the catalog as a pattern: `#` and `.` in it mean themselves. */
function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The member's api session for setup: their id and the invitation answer. */
async function openMemberApi(baseURL: string) {
  const api = await playwrightRequest.newContext({ baseURL });
  try {
    const login = await api.post('/api/auth/login', {
      data: { email: seedUsers.member.email, password: seedUsers.member.password },
    });
    expect(login.status()).toBe(200);
    const { accessToken } = (await login.json()) as { accessToken: string };
    const headers = { Authorization: `Bearer ${accessToken}` };
    const me = await api.get('/api/auth/me', { headers });
    expect(me.status()).toBe(200);
    return { api, headers, id: ((await me.json()) as { id: string }).id };
  } catch (error) {
    await api.dispose();
    throw error;
  }
}

test.describe('the notification center after an access loss on two api instances', () => {
  let browsers: BoundBrowser[] = [];

  test.afterEach(async () => {
    await Promise.all(browsers.map(({ context }) => context.close()));
    browsers = [];
  });

  test('hides a mention in an open center when the member loses its channel', async ({
    browser,
    baseURL,
    locale,
  }) => {
    test.setTimeout(120_000);
    browsers = await openOnDistinctInstances(browser, 2, { baseURL, locale });
    const [ownerBrowser, memberBrowser] = browsers as [BoundBrowser, BoundBrowser];
    const owner = ownerBrowser.page;
    const member = memberBrowser.page;
    expect(ownerBrowser.instanceId).not.toBe(memberBrowser.instanceId);
    await loginAsSeedUser(owner, seedUsers.owner);
    await loginAsSeedUser(member, seedUsers.member);

    const ownerApi = await openOwnerApi(baseURL!);
    const memberApi = await openMemberApi(baseURL!);
    try {
      const channel = await ownerApi.createChannel('PRIVATE');
      const inviteId = await ownerApi.createInvite(channel.id, memberApi.id);
      const accepted = await memberApi.api.post(
        `/api/workspaces/${seedWorkspace.slug}/channels/${channel.id}/invites/${inviteId}/accept`,
        { headers: memberApi.headers },
      );
      expect(accepted.status(), await accepted.text()).toBe(200);

      await member.goto(`/workspaces/${seedWorkspace.slug}`);
      const bell = member.getByRole('button', {
        name: new RegExp(`^${escaped(t('layout.notifications.trigger'))}`),
      });
      await bell.click();
      const rows = member
        .getByRole('list', { name: t('layout.notifications.title') })
        .getByRole('menuitem');
      const firstRow = rows.first();

      await ownerApi.send(channel.id, `access loss <@${memberApi.id}> ${uniqueId()}`);
      const visible = t('layout.notifications.mention.inChannel', {
        name: seedUsers.owner.name,
        channel: channel.name,
      });
      await expect(firstRow).toHaveText(new RegExp(`^${escaped(visible)}`));
      await expect(firstRow).toHaveAttribute(
        'href',
        new RegExp(`^/workspaces/${seedWorkspace.slug}/channels/${channel.id}\\?message=`),
      );

      await owner.goto(channel.path);
      await expect(owner.getByRole('heading', { name: channel.name, level: 1 })).toBeVisible();
      await owner.getByRole('button', { name: t('channel.members'), exact: true }).click();
      const dialog = owner.getByRole('dialog', { name: t('channel.membersTitle') });
      await dialog
        .getByRole('button', {
          name: t('channel.removeMember', { name: seedUsers.member.name }),
          exact: true,
        })
        .click();
      await expect(
        dialog.getByText(t('channel.removeConfirm.title', { name: seedUsers.member.name })),
      ).toBeVisible();
      await dialog
        .getByRole('button', { name: t('channel.removeConfirm.confirm'), exact: true })
        .click();
      await expect(
        dialog.getByRole('button', {
          name: t('channel.removeMember', { name: seedUsers.member.name }),
        }),
      ).toHaveCount(0);

      // Not even who wrote it is named once the channel is lost (UL-884).
      const hidden = t('layout.notifications.mention.hidden', {
        name: t('layout.notifications.mention.someone'),
      });
      await expect(firstRow).toHaveText(new RegExp(`^${escaped(hidden)}`));
      await expect(firstRow).not.toHaveAttribute('href');
    } finally {
      await Promise.all([ownerApi.dispose(), memberApi.api.dispose()]);
    }
  });
});

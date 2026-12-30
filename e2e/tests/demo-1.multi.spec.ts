import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { chooseChannelAction } from '../support/channel-scenario.js';
import { openOnDistinctInstances, type BoundBrowser } from '../support/instances.js';
import { loginAsSeedUser } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';

// Demo 1 (UL-198), the phase 5 exit scenario, on the two-api stand (`pnpm e2e:multi`): the owner
// and the member sit in browsers bound to different api replicas, so every live message below
// crosses instances through the Redis adapter.
//
//   workspace → invitation → project → private channel → messages both ways → the member removed
//   from the private channel stops receiving its messages.
//
// A known gap splits it in two. Nothing can add a second person to a NEW project yet (no project
// members UI or API: only the creator is a member), and a channel invitation offers only project
// members. So the first part creates a workspace, invites the member and creates a project there,
// and the channel part runs in the seed project `DEV` of workspace `dev`, where the seed made the
// member a project member. When project members land, the channel part moves into the new
// project and this test becomes one continuous story.
//
// Waits are for elements and URLs only, never timers.

const SEED_PROJECT_KEY = 'DEV';
const CHANNEL_URL = new RegExp(`/workspaces/${seedWorkspace.slug}/channels/([0-9a-f-]{36})$`);

function feed(page: Page) {
  return page.getByRole('log', { name: t('chat.feed.label') });
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByLabel(t('chat.composer.label'), { exact: true }).fill(text);
  await page.getByRole('button', { name: t('chat.composer.send') }).click();
  await expect(feed(page).getByText(text)).toBeVisible();
}

function membersDialog(page: Page) {
  return page.getByRole('dialog', { name: t('channel.membersTitle') });
}

test.describe('demo 1 on two api instances', () => {
  let browsers: BoundBrowser[] = [];

  test.afterEach(async () => {
    await Promise.all(browsers.map(({ context }) => context.close()));
    browsers = [];
  });

  test('workspace, invitation, project, private channel, messages, removal', async ({
    browser,
    baseURL,
    locale,
  }) => {
    browsers = await openOnDistinctInstances(browser, 2, { baseURL, locale });
    const [ownerBrowser, memberBrowser] = browsers as [BoundBrowser, BoundBrowser];
    const owner = ownerBrowser.page;
    const member = memberBrowser.page;
    expect(ownerBrowser.instanceId).not.toBe(memberBrowser.instanceId);

    await loginAsSeedUser(owner, seedUsers.owner);
    await loginAsSeedUser(member, seedUsers.member);

    const id = randomUUID().replaceAll('-', '').slice(0, 8);

    await test.step('the owner creates a workspace and gets an invitation link', async () => {
      await owner.goto('/workspaces/create');
      await expect(
        owner.getByRole('heading', { name: t('workspace.create.titleName'), level: 1 }),
      ).toBeVisible();
      await owner.getByRole('textbox', { name: t('workspace.create.name') }).fill(`Demo ${id}`);
      await owner.getByRole('textbox', { name: t('workspace.create.slug') }).fill(`demo-${id}`);
      await owner
        .getByRole('button', { name: t('workspace.create.continue'), exact: true })
        .click();
      await expect(
        owner.getByRole('heading', { name: t('workspace.create.titleInvite'), level: 1 }),
      ).toBeVisible();
    });

    const workspaceSlug = `demo-${id}`;
    const inviteField = owner.getByRole('textbox', { name: t('members.invite.link') });
    // UL-477: the token rides in the fragment, which never reaches a server or a proxy log.
    await expect(inviteField).toHaveValue(/\/invite#./);
    const inviteLink = await inviteField.inputValue();

    await test.step('the member accepts the invitation', async () => {
      await member.goto(inviteLink);
      await expect(
        member.getByRole('heading', { name: t('invite.title'), level: 1 }),
      ).toBeVisible();
      await member.getByRole('button', { name: t('invite.join'), exact: true }).click();
      await expect(member).toHaveURL(new RegExp(`/workspaces/${workspaceSlug}$`));
    });

    await test.step('the owner opens the workspace and creates a project', async () => {
      await owner.getByRole('button', { name: t('workspace.create.open'), exact: true }).click();
      await expect(owner).toHaveURL(new RegExp(`/workspaces/${workspaceSlug}$`));
      // The sidebar has a link of the same name.
      await owner
        .getByRole('main')
        .getByRole('link', { name: t('workspace.dashboard.createProject'), exact: true })
        .click();
      await expect(
        owner.getByRole('heading', { name: t('project.create.title'), level: 1 }),
      ).toBeVisible();
      const projectName = `Demo project ${id}`;
      await owner.getByRole('textbox', { name: t('project.form.name') }).fill(projectName);
      await owner.getByRole('textbox', { name: t('project.form.key') }).fill('DEMO');
      await owner.getByRole('button', { name: t('project.create.submit'), exact: true }).click();
      await expect(owner).toHaveURL(new RegExp(`/workspaces/${workspaceSlug}/projects/DEMO$`));
      await expect(owner.getByRole('heading', { name: projectName, level: 1 })).toBeVisible();
    });

    const channelName = `demo-${id}`;
    let channelPath = '';

    await test.step('the owner creates a private channel in the seed project', async () => {
      await owner.goto(
        `/workspaces/${seedWorkspace.slug}/projects/${SEED_PROJECT_KEY}/channels/create`,
      );
      await expect(
        owner.getByRole('heading', { name: t('channel.create.title'), level: 1 }),
      ).toBeVisible();
      await owner.getByRole('textbox', { name: t('channel.form.name') }).fill(channelName);
      await owner.getByRole('switch', { name: t('channel.privateChannel') }).click();
      await expect(owner.getByRole('switch', { name: t('channel.privateChannel') })).toBeChecked();
      await owner.getByRole('button', { name: t('channel.create.submit'), exact: true }).click();
      await expect(owner).toHaveURL(CHANNEL_URL);
      await expect(owner.getByRole('heading', { name: channelName, level: 1 })).toBeVisible();
      channelPath = new URL(owner.url()).pathname;
    });

    await test.step('the owner invites the member, the member accepts', async () => {
      await chooseChannelAction(owner, t('channel.members'));
      const dialog = membersDialog(owner);
      await expect(dialog).toBeVisible();
      await dialog.getByRole('button', { name: t('channel.selectRecipient'), exact: true }).click();
      await owner.getByRole('option', { name: seedUsers.member.name, exact: true }).click();
      await dialog.getByRole('button', { name: t('channel.invite'), exact: true }).click();
      const linkField = dialog.getByRole('textbox', { name: t('channel.inviteLink') });
      await expect(linkField).toHaveValue(/\/channel-invite\//);
      const channelInvite = await linkField.inputValue();
      await owner.keyboard.press('Escape');
      await expect(dialog).toBeHidden();

      await member.goto(channelInvite);
      await expect(
        member.getByRole('heading', { name: t('channel.inviteTitle'), level: 1 }),
      ).toBeVisible();
      await member.getByRole('button', { name: t('channel.acceptInvite'), exact: true }).click();
      await expect(member).toHaveURL(new RegExp(`${channelPath}$`));
      await expect(member.getByRole('heading', { name: channelName, level: 1 })).toBeVisible();
      await expect(feed(member).or(member.getByText(t('chat.feed.emptyTitle')))).toBeVisible();
    });

    await test.step('messages cross instances both ways without a reload', async () => {
      const fromOwner = `From the owner ${randomUUID()}`;
      await send(owner, fromOwner);
      await expect(feed(member).getByText(fromOwner)).toBeVisible();

      const fromMember = `From the member ${randomUUID()}`;
      await send(member, fromMember);
      await expect(feed(owner).getByText(fromMember)).toBeVisible();
    });

    await test.step('the removed member stops receiving the channel', async () => {
      await chooseChannelAction(owner, t('channel.members'));
      const dialog = membersDialog(owner);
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
      await owner.keyboard.press('Escape');
      await expect(dialog).toBeHidden();

      // The open page of the member, on the other replica, loses the channel live (UL-187).
      await expect(
        member.getByRole('heading', { name: t('channel.view.notFound.title'), level: 1 }),
      ).toBeVisible();

      const afterRemoval = `After the removal ${randomUUID()}`;
      await send(owner, afterRemoval);
      await expect(member.getByText(afterRemoval)).toHaveCount(0);
      // A reload does not bring it back either.
      await member.reload();
      await expect(
        member.getByRole('heading', { name: t('channel.view.notFound.title'), level: 1 }),
      ).toBeVisible();
      await expect(member.getByText(afterRemoval)).toHaveCount(0);
    });
  });
});

import { randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Page,
  test,
} from '@playwright/test';
import { confirmEmail, registerFreshUser } from '../support/fresh-user.js';
import { submitPasswordLogin, userMenu } from '../support/login.js';
import { t } from '../support/messages.js';
import { clientOf } from '../support/standup-scenario.js';

const PROJECT_KEY = 'VOC';

// Three accounts of this run's own, each signed in from a browser of its own.
test.use({ storageState: { cookies: [], origins: [] } });

const contexts: BrowserContext[] = [];

test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map((context) => context.close()));
});

type User = Awaited<ReturnType<typeof registerFreshUser>>;

async function createUser(request: APIRequestContext, prefix: string): Promise<User> {
  const user = await registerFreshUser(request, prefix);
  await confirmEmail(request, user.email);
  return user;
}

/**
 * A workspace and project of all three users, with a private channel of the first two and a public
 * one. The third is in the workspace and the project, so only the channel keeps them out.
 */
async function createRoom(request: APIRequestContext, first: User, second: User, outsider: User) {
  const slug = `voc-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const project = `/workspaces/${slug}/projects/${PROJECT_KEY}`;
  const owner = await clientOf(request, first);
  const guest = await clientOf(request, second);
  const other = await clientOf(request, outsider);

  await owner.send('POST', '/workspaces', { name: `Voice ${slug}`, slug });
  const ids: string[] = [];
  for (const client of [guest, other]) {
    const { token } = await owner.send<{ token: string }>('POST', `/workspaces/${slug}/invites`, {
      role: 'MEMBER',
    });
    await client.send('POST', '/invites/accept', { token });
    ids.push((await client.send<{ id: string }>('GET', '/auth/me')).id);
  }
  await owner.send('POST', `/workspaces/${slug}/projects`, { name: 'Voice', key: PROJECT_KEY });
  for (const userId of ids) await owner.send('POST', `${project}/members`, { userId });
  const createChannel = async (type: 'PUBLIC' | 'PRIVATE', name: string) =>
    (await owner.send<{ id: string }>('POST', `${project}/channels`, { type, name })).id;
  const channelId = await createChannel('PRIVATE', 'call');
  const openChannelId = await createChannel('PUBLIC', 'lobby');
  const channel = `/workspaces/${slug}/channels/${channelId}`;
  const invite = await owner.send<{ id: string }>('POST', `${channel}/invites`, {
    recipientId: ids[0],
  });
  await guest.send('POST', `${channel}/invites/${invite.id}/accept`);

  return {
    path: channel,
    /** The answer to the outsider's own request for a voice token of a channel. */
    tokenOfOutsider: (id: 'private' | 'public') =>
      request.post(
        `/api/workspaces/${slug}/channels/${id === 'private' ? channelId : openChannelId}/voice/token`,
        { headers: other.headers },
      ),
  };
}

const controls = (page: Page) =>
  page.getByRole('group', { name: t('channel.voice.label'), exact: true });

const control = (page: Page, key: 'join' | 'leave' | 'mute' | 'unmute') =>
  controls(page).getByRole('button', { name: t(`channel.voice.${key}`), exact: true });

const room = (page: Page) =>
  page.getByRole('region', { name: t('channel.voice.participants.label'), exact: true });

const rows = (page: Page) => room(page).getByRole('listitem');

const row = (page: Page, user: User) => rows(page).filter({ hasText: user.name });

const mutedMark = (page: Page, user: User) =>
  row(page, user).getByRole('img', { name: t('channel.voice.participants.muted'), exact: true });

/** A browser of the user's own, signed in and on the channel. */
async function openChannel(page: Page, user: User, path: string): Promise<void> {
  await page.goto('/login');
  await submitPasswordLogin(page, user);
  await expect(userMenu(page, user.name)).toBeVisible();
  await page.goto(path);
}

async function join(page: Page): Promise<void> {
  await control(page, 'join').click();
  const alert = controls(page).getByRole('alert');
  // The token, the connection to LiveKit and the microphone: slower than the rest of the page.
  await expect(room(page).or(alert).first()).toBeVisible({ timeout: 20_000 });
  // A refusal fails here with its own text, for example that voice is not set up.
  await expect(alert).toHaveText([]);
  // The button reads "Mute" only once the microphone is published.
  await expect(control(page, 'mute')).toBeVisible();
}

/**
 * UL-740: two people in a channel's voice room see each other, a muted microphone and a leave reach
 * the other one, and someone outside the channel cannot enter. Only the lists are checked, never
 * the sound.
 */
test('shows two people each other in the voice room and keeps an outsider out', async ({
  page,
  request,
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  const first = await createUser(request, 'voa');
  const second = await createUser(request, 'vob');
  const outsider = await createUser(request, 'voc');
  const channel = await createRoom(request, first, second, outsider);

  const newPage = async () => {
    const context = await browser.newContext({
      baseURL: testInfo.project.use.baseURL,
      locale: testInfo.project.use.locale,
      permissions: ['microphone'],
      storageState: { cookies: [], origins: [] },
    });
    contexts.push(context);
    return context.newPage();
  };

  await test.step('the first joins', async () => {
    await openChannel(page, first, channel.path);
    await join(page);
    await expect(rows(page)).toHaveCount(1);
  });
  const secondPage = await newPage();
  await test.step('the second joins', async () => {
    await openChannel(secondPage, second, channel.path);
    await join(secondPage);
    for (const open of [page, secondPage]) {
      await expect(rows(open)).toHaveCount(2);
      await expect(row(open, first)).toBeVisible();
      await expect(row(open, second)).toBeVisible();
      await expect(mutedMark(open, first)).toHaveCount(0);
      await expect(mutedMark(open, second)).toHaveCount(0);
    }
  });

  await test.step('the first mutes and the second sees it', async () => {
    await control(page, 'mute').click();
    await expect(control(page, 'unmute')).toBeVisible();
    await expect(mutedMark(secondPage, first)).toBeVisible();
    await expect(mutedMark(secondPage, second)).toHaveCount(0);
  });

  await test.step('the first leaves and drops off the list', async () => {
    await control(page, 'leave').click();
    await expect(control(page, 'join')).toBeVisible();
    await expect(room(page)).toHaveCount(0);
    await expect(rows(secondPage)).toHaveCount(1);
    await expect(row(secondPage, second)).toBeVisible();
    await expect(
      room(secondPage).getByText(t('channel.voice.participants.count', { count: '1' }), {
        exact: true,
      }),
    ).toBeVisible();
  });

  await test.step('someone outside the channel cannot enter', async () => {
    const outsiderPage = await newPage();
    await openChannel(outsiderPage, outsider, channel.path);
    await expect(
      outsiderPage.getByRole('heading', { level: 1, name: t('channel.view.notFound.title') }),
    ).toBeVisible();
    await expect(controls(outsiderPage)).toHaveCount(0);
    const refused = await channel.tokenOfOutsider('private');
    expect(refused.status()).toBe(404);
    expect(await refused.json()).toMatchObject({ code: 'channel.not_found' });
    // The control: the same person and server give a token where they may read the channel.
    expect((await channel.tokenOfOutsider('public')).status()).toBe(200);
  });
});

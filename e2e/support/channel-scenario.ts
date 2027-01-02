import { randomUUID } from 'node:crypto';
import {
  type Browser,
  request as playwrightRequest,
  type Page,
  type TestInfo,
} from '@playwright/test';
import { newClientMsgId } from './client-msg-id.js';
import { loginAsSeedUser } from './login.js';
import { t } from './messages.js';
import { resetCreateQuota, resetMessageSendQuota } from './rate-limits.js';
import { type SeedUser, seedUsers, seedWorkspace } from './seed-users.js';
import { expect } from './test.js';

/**
 * What the two-person channel scenarios (UL-735 to UL-737) share: a channel of the test's own in
 * the seed project, the owner's browser next to the saved member session, and the feed.
 */

/** The project apps/api/prisma/seed.ts creates; both seed users are its members. */
export const PROJECT_KEY = 'DEV';

export function uniqueId(): string {
  return randomUUID().replaceAll('-', '').slice(0, 16);
}

export function feed(page: Page) {
  return page.getByRole('log', { name: t('chat.feed.label') });
}

/** The feed row of the message with this text. */
export function messageRow(page: Page, text: string) {
  return feed(page).getByRole('article').filter({ hasText: text });
}

/**
 * Sends through the composer, expects the api to store the message, waits until the feed shows it
 * and returns its id. A send that is meant to fail or to stay queued takes the steps itself.
 */
export async function sendMessage(page: Page, text: string): Promise<string> {
  await page.getByLabel(t('chat.composer.label'), { exact: true }).fill(text);
  // The feed shows a failed send too: without the status the test would fail later, at a receiver
  // that saw nothing. A 401 is the client renewing its token before it sends again.
  const [response] = await Promise.all([
    page.waitForResponse(
      (answer) =>
        answer.request().method() === 'POST' &&
        /^\/api\/channels\/[^/]+\/messages$/.test(new URL(answer.url()).pathname) &&
        answer.status() !== 401,
    ),
    page.getByRole('button', { name: t('chat.composer.send') }).click(),
  ]);
  expect(response.status(), 'the answer to the send').toBe(201);
  await expect(feed(page).getByText(text, { exact: true })).toBeVisible();
  return ((await response.json()) as { id: string }).id;
}

/** Picks an entry of the channel header's `⋯` menu: Members, Settings or Leave channel (UL-1081). */
export async function chooseChannelAction(page: Page, action: string): Promise<void> {
  await page.getByRole('button', { name: t('channel.view.more'), exact: true }).click();
  await page.getByRole('menuitem', { name: action, exact: true }).click();
}

/** Opens a message's menu and picks an entry of it. */
export async function chooseMessageAction(page: Page, text: string, action: string): Promise<void> {
  const row = messageRow(page, text);
  // The menu button shows, and takes the pointer, only over its row.
  await row.hover();
  await row.getByRole('button', { name: t('chat.feed.messageActions') }).click();
  await page.getByRole('menuitem', { name: action, exact: true }).click();
}

/** The owner, signed in through the form in a browser of their own. Close the context after. */
export async function openOwnerBrowser(browser: Browser, testInfo: TestInfo) {
  const context = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    locale: testInfo.project.use.locale,
    storageState: { cookies: [], origins: [] },
  });
  const page = await context.newPage();
  await loginAsSeedUser(page, seedUsers.owner);
  return { context, page };
}

/** The owner's api session, to set a test up without the UI. Dispose it after. */
export function openOwnerApi(baseURL: string) {
  return openSeedUserApi(baseURL, seedUsers.owner);
}

/** The api session of a seed user, apart from the browser's. Dispose it after. */
export async function openSeedUserApi(baseURL: string, user: SeedUser) {
  const api = await playwrightRequest.newContext({ baseURL });
  const login = await api.post('/api/auth/login', {
    data: { email: user.email, password: user.password },
  });
  expect(login.status()).toBe(200);
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { Authorization: `Bearer ${accessToken}` };
  let sent = 0;

  return {
    async createChannel(type: 'PUBLIC' | 'PRIVATE') {
      await resetCreateQuota();
      const name = `e2e-${uniqueId()}`;
      const created = await api.post(
        `/api/workspaces/${seedWorkspace.slug}/projects/${PROJECT_KEY}/channels`,
        { headers, data: { type, name, description: '' } },
      );
      expect(created.status(), await created.text()).toBe(201);
      const { id } = (await created.json()) as { id: string };
      return { id, name, path: `/workspaces/${seedWorkspace.slug}/channels/${id}` };
    },
    async createInvite(channelId: string, recipientId: string): Promise<string> {
      const created = await api.post(
        `/api/workspaces/${seedWorkspace.slug}/channels/${channelId}/invites`,
        { headers, data: { recipientId } },
      );
      expect(created.status(), await created.text()).toBe(201);
      return ((await created.json()) as { id: string }).id;
    },
    /** The id of the user of this session. */
    async userId(): Promise<string> {
      const me = await api.get('/api/auth/me', { headers });
      expect(me.status(), await me.text()).toBe(200);
      return ((await me.json()) as { id: string }).id;
    },
    async acceptInvite(channelId: string, inviteId: string): Promise<void> {
      const accepted = await api.post(
        `/api/workspaces/${seedWorkspace.slug}/channels/${channelId}/invites/${inviteId}/accept`,
        { headers },
      );
      expect(accepted.status(), await accepted.text()).toBe(200);
    },
    async send(channelId: string, body: string): Promise<void> {
      // Faster than a person types: over the per-user send limit (UL-417: 5 per 5 s).
      if (sent % 5 === 0) await resetMessageSendQuota();
      sent += 1;
      const response = await api.post(`/api/channels/${channelId}/messages`, {
        headers,
        data: { clientMsgId: newClientMsgId(), body },
      });
      expect(response.status(), await response.text()).toBe(201);
    },
    dispose: () => api.dispose(),
  };
}

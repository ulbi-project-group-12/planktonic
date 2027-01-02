import { randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  type Locator,
  type Page,
  request as playwrightRequest,
} from '@playwright/test';
import { newClientMsgId } from './client-msg-id.js';
import type { Translate } from './messages.js';
import { resetCreateQuota, resetMessageSendQuota } from './rate-limits.js';
import { seedUsers, seedWorkspace } from './seed-users.js';
import { expect } from './test.js';

/** A public channel of a test's own, which the owner fills with messages through the api. */

/** The project apps/api/prisma/seed.ts creates; both seed users are its members. */
const PROJECT_KEY = 'DEV';

const contexts: APIRequestContext[] = [];

/** For `test.afterEach`: the api sessions the channels were filled through. */
export async function disposeUnreadChannels(): Promise<void> {
  await Promise.all(contexts.splice(0).map((context) => context.dispose()));
}

export interface UnreadChannel {
  id: string;
  name: string;
  path: string;
  /** The owner sends messages up to number `last`; the numbers are the messages' seqs. */
  fillTo: (last: number) => Promise<void>;
  /** The address of message number `seq`, as a saved message or a task links to it. */
  linkTo: (seq: number) => string;
  /** The owner pins message number `seq`. */
  pin: (seq: number) => Promise<void>;
  /** The owner forwards message number `seq` into the same channel: the copy links to it. */
  forward: (seq: number) => Promise<void>;
}

/**
 * Presses "Mark all read" until the bar is gone: the bar ignores a pointer press for half a second
 * after it appeared or moved (UL-855), and a test can be that fast.
 */
export async function markAllRead(page: Page, t: Translate): Promise<void> {
  const bar = page.getByRole('region', { name: t('chat.feed.unreadAbove.region') });
  // The loop below takes a hidden bar for done, so the bar has to be there first.
  await expect(bar).toBeVisible();
  await expect(async () => {
    if (await bar.isVisible()) {
      await bar
        .getByRole('button', { name: t('chat.feed.unreadAbove.markAll') })
        .click({ timeout: 1000 });
    }
    await expect(bar).toBeHidden({ timeout: 1000 });
  }).toPass();
}

/**
 * Presses "Mark all read" once, after the bar has stood still for longer than it ignores a press
 * (500 ms, UL-855). `markAllRead` presses again, so it would hide a button that needs two presses.
 */
export async function markAllReadWithOnePress(page: Page, t: Translate): Promise<void> {
  const bar = page.getByRole('region', { name: t('chat.feed.unreadAbove.region') });
  await expect(bar).toBeVisible();
  await bar.evaluate(
    (element: { getBoundingClientRect: () => { top: number } }) =>
      new Promise<void>((done) => {
        let top = element.getBoundingClientRect().top;
        let since = performance.now();
        const look = () => {
          const next = element.getBoundingClientRect().top;
          if (next !== top) {
            top = next;
            since = performance.now();
          }
          if (performance.now() - since < 700) setTimeout(look, 16);
          else done();
        };
        look();
      }),
  );
  await bar.getByRole('button', { name: t('chat.feed.unreadAbove.markAll') }).click();
  await expect(bar).toBeHidden();
}

/** How far the feed is from its end once it has stood still for longer than it corrects itself. */
export function settledGap(feed: Locator): Promise<number> {
  return feed.evaluate(
    (list: { scrollHeight: number; scrollTop: number; clientHeight: number }) =>
      new Promise<number>((done) => {
        let top = list.scrollTop;
        let since = performance.now();
        const look = () => {
          if (list.scrollTop !== top) {
            top = list.scrollTop;
            since = performance.now();
          }
          if (performance.now() - since < 500) setTimeout(look, 16);
          else done(list.scrollHeight - list.scrollTop - list.clientHeight);
        };
        look();
      }),
  );
}

export function bodyOf(seq: number): string {
  return `Unread message ${String(seq)}`;
}

/** The project the channel is created in: the seed's, or one of the test's own. */
export interface ChannelPlace {
  workspaceSlug: string;
  projectKey: string;
}

export async function createChannel(
  baseURL: string,
  { workspaceSlug, projectKey }: ChannelPlace = {
    workspaceSlug: seedWorkspace.slug,
    projectKey: PROJECT_KEY,
  },
): Promise<UnreadChannel> {
  const owner = await playwrightRequest.newContext({ baseURL });
  contexts.push(owner);
  const login = await owner.post('/api/auth/login', {
    data: { email: seedUsers.owner.email, password: seedUsers.owner.password },
  });
  expect(login.status()).toBe(200);
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { Authorization: `Bearer ${accessToken}` };

  await resetCreateQuota();
  const name = `unread-${randomUUID().slice(0, 8)}`;
  const created = await owner.post(
    `/api/workspaces/${workspaceSlug}/projects/${projectKey}/channels`,
    { headers, data: { type: 'PUBLIC', name, description: '' } },
  );
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };

  const path = `/workspaces/${workspaceSlug}/channels/${id}`;
  const messageIds: string[] = [];
  let sent = 0;
  const idOf = (seq: number) => {
    const messageId = messageIds[seq - 1];
    if (messageId === undefined) throw new Error(`message ${String(seq)} has not been sent`);
    return messageId;
  };
  return {
    id,
    name,
    path,
    linkTo: (seq) => `${path}?message=${idOf(seq)}`,
    pin: async (seq) => {
      const response = await owner.put(`/api/channels/${id}/pins/${idOf(seq)}`, { headers });
      expect(response.ok(), await response.text()).toBe(true);
    },
    forward: async (seq) => {
      await resetMessageSendQuota();
      const response = await owner.post(`/api/channels/${id}/messages/${idOf(seq)}/forward`, {
        headers,
        data: { targetChannelId: id, clientMsgId: newClientMsgId() },
      });
      expect(response.status(), await response.text()).toBe(201);
      messageIds.push(((await response.json()) as { id: string }).id);
      sent += 1;
    },
    fillTo: async (last) => {
      for (let inBatch = 0; sent < last; inBatch += 1) {
        // Far over the per-user send limit (UL-417: 5 per 5 s).
        if (inBatch % 5 === 0) await resetMessageSendQuota();
        sent += 1;
        const response = await owner.post(`/api/channels/${id}/messages`, {
          headers,
          data: { clientMsgId: newClientMsgId(), body: bodyOf(sent) },
        });
        expect(response.status(), await response.text()).toBe(201);
        messageIds.push(((await response.json()) as { id: string }).id);
      }
    },
  };
}

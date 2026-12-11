import { randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  expect,
  request as playwrightRequest,
  test,
} from '@playwright/test';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';

/**
 * UL-273: who may download a file of a private channel, through the api the browser calls. Three
 * refusals, with the two seed users: the owner creates a private channel and sends a file there.
 *
 * 1. The member, not in the channel, gets 403 `file.download_forbidden` on the download request.
 * 2. Invited, they get a link that serves the file; removed from the channel again, a new download
 *    request is 403. A link issued before the removal cannot be revoked (architecture §9): it only
 *    lives `FILE_DOWNLOAD_URL_TTL_SECONDS`, which is why the third case matters.
 * 3. A link past its lifetime serves nothing. The e2e stand sets the lifetime to 5 s
 *    (scripts/e2e.mjs), so the test waits seconds, not two minutes.
 *
 * Everything goes over HTTP: the subject is the access check on every path, not the feed UI. The
 * file goes to the store by the presigned PUT, exactly as the composer sends it.
 */

/** The project apps/api/prisma/seed.ts creates; both seed users are its members. */
const PROJECT_KEY = 'DEV';
/** What scripts/e2e.mjs sets FILE_DOWNLOAD_URL_TTL_SECONDS to. */
const LINK_TTL_SECONDS = 5;

// The api calls carry their own Bearer tokens; no saved browser session is needed.
test.use({ storageState: { cookies: [], origins: [] } });

interface Client {
  id: string;
  get: (path: string) => ReturnType<APIRequestContext['get']>;
  post: (path: string, data?: unknown) => ReturnType<APIRequestContext['post']>;
  delete: (path: string) => ReturnType<APIRequestContext['delete']>;
}

const contexts: APIRequestContext[] = [];

test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map((context) => context.dispose()));
});

/** Signs a seed user in through `POST /api/auth/login` and returns an authorized client. */
async function signIn(baseURL: string, user: { email: string; password: string }): Promise<Client> {
  const context = await playwrightRequest.newContext({ baseURL });
  contexts.push(context);
  const login = await context.post('/api/auth/login', {
    data: { email: user.email, password: user.password },
  });
  expect(login.status(), await login.text()).toBe(200);
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { Authorization: `Bearer ${accessToken}` };
  const me = await context.get('/api/auth/me', { headers });
  expect(me.status()).toBe(200);
  const { id } = (await me.json()) as { id: string };
  return {
    id,
    get: (path) => context.get(path, { headers }),
    post: (path, data) => context.post(path, { headers, data }),
    delete: (path) => context.delete(path, { headers }),
  };
}

/** A UUIDv7 for `clientMsgId`: the api accepts only v7 keys (UL-126). */
function newClientMsgId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let rest = Date.now();
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  bytes[6] = 0x70 | ((bytes[6] ?? 0) & 0x0f);
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function createPrivateChannel(owner: Client): Promise<string> {
  const response = await owner.post(
    `/api/workspaces/${seedWorkspace.slug}/projects/${PROJECT_KEY}/channels`,
    { type: 'PRIVATE', name: `files-${randomUUID().slice(0, 8)}`, description: '' },
  );
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

/** Uploads a text file by presigned PUT, completes it and sends it with a message. */
async function sendFile(owner: Client, channelId: string, content: string): Promise<string> {
  const size = Buffer.byteLength(content);
  const issued = await owner.post('/api/files/upload-url', {
    channelId,
    name: 'secret-plan.txt',
    size,
    mime: 'text/plain',
  });
  expect(issued.status(), await issued.text()).toBe(201);
  const { file, uploadUrl, uploadHeaders } = (await issued.json()) as {
    file: { id: string };
    uploadUrl: string;
    uploadHeaders: Record<string, string>;
  };

  const put = await fetch(uploadUrl, { method: 'PUT', headers: uploadHeaders, body: content });
  expect(put.status).toBe(200);

  const completed = await owner.post(`/api/files/${file.id}/complete`);
  expect(completed.status(), await completed.text()).toBe(200);
  expect(await completed.json()).toMatchObject({ status: 'READY' });

  const message = await owner.post(`/api/channels/${channelId}/messages`, {
    clientMsgId: newClientMsgId(),
    body: 'the plan',
    attachmentIds: [file.id],
  });
  expect(message.status(), await message.text()).toBe(201);
  return file.id;
}

async function inviteAndAccept(owner: Client, member: Client, channelId: string): Promise<void> {
  const channelPath = `/api/workspaces/${seedWorkspace.slug}/channels/${channelId}`;
  const invite = await owner.post(`${channelPath}/invites`, { recipientId: member.id });
  expect(invite.status(), await invite.text()).toBe(201);
  const { id: inviteId } = (await invite.json()) as { id: string };
  const accepted = await member.post(`${channelPath}/invites/${inviteId}/accept`);
  expect(accepted.status(), await accepted.text()).toBe(200);
}

function downloadLink(client: Client, fileId: string) {
  return client.get(`/api/files/${fileId}/download`);
}

async function expectForbidden(client: Client, fileId: string): Promise<void> {
  const response = await downloadLink(client, fileId);
  expect(response.status()).toBe(403);
  expect(await response.json()).toMatchObject({ code: 'file.download_forbidden' });
}

async function linkOf(client: Client, fileId: string) {
  const response = await downloadLink(client, fileId);
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as { url: string; expiresAt: string };
}

test.describe('downloading a file of a private channel (UL-273)', () => {
  test('refuses someone outside the channel, and a member once removed', async ({ baseURL }) => {
    const owner = await signIn(baseURL!, seedUsers.owner);
    const member = await signIn(baseURL!, seedUsers.member);
    const channelId = await createPrivateChannel(owner);
    const content = `private ${randomUUID()}`;
    const fileId = await sendFile(owner, channelId, content);

    // 1. Not in the private channel: no link, whoever knows the file id.
    await expectForbidden(member, fileId);

    // 2. A member of the channel gets a link that serves the file...
    await inviteAndAccept(owner, member, channelId);
    const { url } = await linkOf(member, fileId);
    const served = await fetch(url);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe(content);

    // ...and once removed, a new download request is refused.
    const removed = await owner.delete(
      `/api/workspaces/${seedWorkspace.slug}/channels/${channelId}/members/${member.id}`,
    );
    expect(removed.status(), await removed.text()).toBe(204);
    await expectForbidden(member, fileId);

    // The owner, still a member, keeps access: the refusal is about the member, not the file.
    await linkOf(owner, fileId);
  });

  test('serves nothing from a link past its lifetime', async ({ baseURL }) => {
    const owner = await signIn(baseURL!, seedUsers.owner);
    const channelId = await createPrivateChannel(owner);
    const content = `short-lived ${randomUUID()}`;
    const fileId = await sendFile(owner, channelId, content);

    const before = Date.now();
    const { url, expiresAt } = await linkOf(owner, fileId);
    const after = Date.now();
    // The stand's lifetime, not the production 120 s: the setting reached the api.
    const expiry = new Date(expiresAt).getTime();
    expect(expiry - before).toBeGreaterThanOrEqual(LINK_TTL_SECONDS * 1000);
    expect(expiry - after).toBeLessThanOrEqual(LINK_TTL_SECONDS * 1000);

    const fresh = await fetch(url);
    expect(fresh.status).toBe(200);
    expect(await fresh.text()).toBe(content);

    // Past the signed lifetime the same link is refused. Polled rather than one fixed sleep, so a
    // store clock a little behind the runner costs a few seconds, not a failure.
    await new Promise((resolve) => setTimeout(resolve, expiry - Date.now() + 500));
    let expired = await fetch(url);
    await expect
      .poll(
        async () => {
          expired = await fetch(url);
          return expired.status;
        },
        { timeout: 15_000, intervals: [500, 1000] },
      )
      // SeaweedFS answers an expired signature with 403 AccessDenied; any refusal will do.
      .toBeGreaterThanOrEqual(400);
    expect(await expired.text()).not.toContain(content);
  });
});

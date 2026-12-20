import { randomUUID } from 'node:crypto';
import { expect, type Request, test } from '@playwright/test';
import { loginAsSeedUser, userMenu } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';

/**
 * UL-804: two tabs of one browser share the refresh cookie. When somebody signs in as another user
 * in one of them without signing out, the other tab must not go on with the new user's token.
 */

const CHANNEL_ID = '00000000-0000-7000-8000-000000000001';
const CHANNEL_PATH = `/workspaces/${seedWorkspace.slug}/channels/${CHANNEL_ID}`;
const MESSAGES_PATH = `/api/channels/${CHANNEL_ID}/messages`;

// The subject is signing in, so the test starts as a guest and leaves the saved session alone.
test.use({ storageState: { cookies: [], origins: [] } });

/** The id of the user whose access token a request carries. Never the token: it must not be logged. */
function senderOf(request: Request): string | undefined {
  const payload = request.headers().authorization?.split('.')[1];
  if (payload === undefined) return undefined;
  return (JSON.parse(Buffer.from(payload, 'base64url').toString()) as { sub: string }).sub;
}

test('a tab opens the app again when another account signs in from a neighbour tab', async ({
  page,
  context,
}) => {
  const { member, owner } = seedUsers;
  await loginAsSeedUser(page, member);

  // Who the first tab's requests were sent as: by the open document, then by the one after it.
  const senders = { before: new Set<string>(), after: new Set<string>() };
  let document: keyof typeof senders = 'before';
  let posts = 0;
  const loads: string[] = [];
  await page.goto(CHANNEL_PATH);
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      loads.push(new URL(request.url()).pathname);
    }
    if (request.method() === 'POST' && request.url().endsWith(MESSAGES_PATH)) posts += 1;
    const sender = senderOf(request);
    if (sender !== undefined) senders[document].add(sender);
  });
  page.on('framenavigated', (frame) => {
    // The new document is in place; what it sends is the new user's own.
    if (frame === page.mainFrame() && loads.length > 0) document = 'after';
  });
  await expect(page.getByRole('heading', { level: 1, name: 'general' })).toBeVisible();
  const composer = page.getByLabel(t('chat.composer.label'), { exact: true });
  await expect(composer).toBeEditable();

  const neighbour = await context.newPage();
  await loginAsSeedUser(neighbour, owner);
  // A sign-in elsewhere does not disturb this tab while its own token still works.
  await expect(userMenu(page, member.name)).toBeVisible();

  // The api answers as if the first tab's 15-minute token had run out, so the tab refreshes it.
  await page.route(`**${MESSAGES_PATH}`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    return route.fulfill({
      status: 401,
      json: { statusCode: 401, code: 'auth.unauthorized', message: 'Unauthorized' },
    });
  });
  await composer.fill(`ul804-${randomUUID()}`);
  await page.getByRole('button', { name: t('chat.composer.send') }).click();

  await expect(page).toHaveURL(/\/workspaces$/);
  await expect(userMenu(page, owner.name)).toBeVisible();
  expect(loads).toEqual(['/workspaces']);
  // The message went out once, as its author, and was not repeated with the new token.
  expect(posts).toBe(1);
  expect(senders.before.size).toBe(1);
  expect(senders.after.size).toBe(1);
  expect([...senders.after]).not.toEqual([...senders.before]);
});

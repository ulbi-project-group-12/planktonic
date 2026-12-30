import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { confirmEmail, registerFreshUser } from '../support/fresh-user.js';
import { expectSignedIn, signOut, submitPasswordLogin } from '../support/login.js';

/**
 * UL-1078: a sign-out does not wait for the browser's push service, and what is left of it never
 * takes the subscription of whoever signs in next, in another tab either.
 */

// The subject is signing in and out, so the test starts as a guest and leaves the saved session alone.
test.use({ storageState: { cookies: [], origins: [] } });

/**
 * A browser with notifications allowed and a push subscription, whose push service answers only when
 * `pushStub.answer()` is called. `log` holds the logout and the push calls in their order.
 */
const PUSH_STUB = `(() => {
  const log = [];
  const waiting = [];
  const subscription = {
    endpoint: 'https://push.invalid/e2e',
    toJSON: () => ({ endpoint: 'https://push.invalid/e2e', keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: async () => log.push('unsubscribe') > 0,
  };
  const getSubscription = () => {
    log.push('getSubscription');
    return new Promise((resolve) => waiting.push(() => resolve(subscription)));
  };
  const registration = { pushManager: { getSubscription } };
  const stub = (target, name, value) =>
    Object.defineProperty(target, name, { configurable: true, value });
  stub(navigator, 'serviceWorker', {
    register: async () => registration,
    getRegistration: async () => registration,
  });
  stub(window, 'Notification', { permission: 'granted' });
  const send = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (input === '/api/auth/logout') log.push('logout');
    return send(input, init);
  };
  window.pushStub = {
    log,
    // Resolves once everything that waited only for the answer has run.
    answer: () => {
      for (const resolve of waiting.splice(0)) resolve();
      return new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
})()`;

const pushLog = (page: Page) => page.evaluate<string[]>('window.pushStub.log');
const answerPush = (page: Page) => page.evaluate('window.pushStub.answer()');

async function registerUser(request: APIRequestContext) {
  const user = await registerFreshUser(request, 'psh');
  await confirmEmail(request, user.email);
  return user;
}

/** Signs in through the form; the start of the session asks the push service, which stays silent. */
async function signInWithPush(page: Page, user: { name: string; email: string; password: string }) {
  await page.goto('/login');
  await submitPasswordLogin(page, user);
  await expectSignedIn(page, user.name);
  await expect.poll(() => pushLog(page)).toEqual(['getSubscription']);
  await page.evaluate('window.pushStub.log.length = 0');
}

test.beforeEach(({ context }) => context.addInitScript(PUSH_STUB));

test('signs out while the push service does not answer', async ({ page, request }) => {
  const user = await registerUser(request);
  await signInWithPush(page, user);

  await signOut(page, user.name);

  await expect.poll(() => pushLog(page)).toEqual(['logout', 'getSubscription']);
  expect((await page.request.post('/api/auth/refresh')).status()).toBe(401);

  // Nobody has signed in since: the answer, once it comes, ends the subscription.
  await answerPush(page);
  expect(await pushLog(page)).toEqual(['logout', 'getSubscription', 'unsubscribe']);
});

test('a late push service leaves the subscription to the person who signed in in another tab', async ({
  page,
  context,
  request,
}) => {
  const [leaving, next] = [await registerUser(request), await registerUser(request)];
  await signInWithPush(page, leaving);
  await signOut(page, leaving.name);
  await expect.poll(() => pushLog(page)).toEqual(['logout', 'getSubscription']);

  const neighbour = await context.newPage();
  await signInWithPush(neighbour, next);
  await answerPush(page);

  expect(await pushLog(page)).toEqual(['logout', 'getSubscription']);
  await neighbour.reload();
  await expectSignedIn(neighbour, next.name);
});

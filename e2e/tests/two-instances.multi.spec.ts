import { expect, test } from '@playwright/test';
import {
  healthInstanceOf,
  openOnDistinctInstances,
  pageInstanceOf,
  stickyCookieName,
  type BoundBrowser,
} from '../support/instances.js';
import { loginAsSeedUser } from '../support/login.js';
import { diag, watchFrames, watchPresence } from '../support/diag.js';
import { seedUsers } from '../support/seed-users.js';

// TZ-PROD-13: users on different backend instances. Two seed users sign in, each in an isolated
// browser context bound to its own api replica behind Traefik; the test proves through the sticky
// cookie `io_srv` and the replicas' `instanceId` that the two browsers live on different
// instances, and that signing in kept each on its replica. Runs on the two-api stand only
// (`pnpm e2e:multi`).
test.describe('two users on two api instances', () => {
  let browsers: BoundBrowser[] = [];

  let stop: (() => Promise<void>) | undefined;
  test.afterEach(async () => {
    diag('two-instances: closing');
    await Promise.all(browsers.map(({ context }) => context.close()));
    diag('two-instances: closed');
    await stop?.();
    browsers = [];
  });

  test('each user signs in on a different api replica and stays there', async ({
    browser,
    baseURL,
    locale,
  }) => {
    diag('=== two-instances');
    stop = await watchPresence();
    browsers = await openOnDistinctInstances(browser, 2, { baseURL, locale });
    watchFrames(browsers[1]!.page, 'two-instances member');
    const [owner, member] = browsers as [BoundBrowser, BoundBrowser];

    expect(owner.instanceId).not.toBe(member.instanceId);
    expect(owner.stickyCookie).not.toBe(member.stickyCookie);

    await loginAsSeedUser(owner.page, seedUsers.owner);
    await loginAsSeedUser(member.page, seedUsers.member);

    for (const bound of [owner, member]) {
      // Signing in did not move the browser: the same cookie value, and both the page's own
      // requests and the context's request client still reach the replica it was bound to.
      const cookies = await bound.context.cookies();
      const sticky = cookies.filter((cookie) => cookie.name === stickyCookieName);
      expect(sticky.map((cookie) => cookie.value)).toEqual([bound.stickyCookie]);
      expect(await pageInstanceOf(bound.page)).toBe(bound.instanceId);
      expect(await healthInstanceOf(bound.context)).toBe(bound.instanceId);
    }
  });
});

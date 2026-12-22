import { expect, test } from '@playwright/test';
import { loginAsSeedUser, signOut, submitPasswordLogin, userMenu } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers } from '../support/seed-users.js';

/**
 * UL-839: a request of a person who has signed out in another tab may be answered after that. The
 * answer is theirs: it must not reach the screen, the cache or the cookies of whoever is next.
 */

// The subject is signing in and out, so the test starts as a guest and leaves the saved session alone.
test.use({ storageState: { cookies: [], origins: [] } });

test('a tab shows nothing of the person who signed out in another tab to the next one', async ({
  page,
  context,
}) => {
  const { member, owner } = seedUsers;
  const lateName = 'Late Answer';
  await loginAsSeedUser(page, member);
  const [profile] = await Promise.all([
    page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/auth/me' && response.ok(),
    ),
    page.goto('/settings/profile'),
  ]);
  const me = (await profile.json()) as Record<string, unknown>;

  // The member's save waits for its answer. It never reaches the api, so the seed user stays as it
  // is; the answer is the profile as the api would return it, with a new name and in Russian.
  let answer: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route('**/api/users/me', async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    await released;
    return route.fulfill({ json: { ...me, name: lateName, locale: 'ru' } });
  });
  await page.getByLabel(t('account.profile.form.name'), { exact: true }).fill(lateName);
  await Promise.all([
    page.waitForRequest(
      (request) =>
        request.method() === 'PATCH' && new URL(request.url()).pathname === '/api/users/me',
    ),
    page.getByRole('button', { name: t('common.actions.save'), exact: true }).click(),
  ]);

  const neighbour = await context.newPage();
  await neighbour.goto('/workspaces');
  await signOut(neighbour, member.name);

  // The first tab leaves by itself, and only then gets the member's answer.
  await expect(page).toHaveURL(/\/login(?:\?|$)/);
  const title = page.getByRole('heading', { name: t('auth.login.title'), level: 1 });
  await expect(title).toBeVisible();
  const late = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      new URL(response.url()).pathname === '/api/users/me',
  );
  answer();
  await (await late).finished();

  // The next person signs in without a reload: what the tab kept in memory would show now.
  await submitPasswordLogin(page, owner);
  await expect(userMenu(page, owner.name)).toBeVisible();
  await expect(userMenu(page, member.name)).toHaveCount(0);
  await expect(page.getByText(lateName)).toHaveCount(0);
  // A toast stays for 15 seconds, so one shown on the login screen would still be here.
  await expect(page.getByText(t('account.profile.form.saved'), { exact: true })).toHaveCount(0);
  // The member's language did not get into the cookies the server reads.
  await page.reload();
  await expect(userMenu(page, owner.name)).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

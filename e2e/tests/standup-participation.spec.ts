import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { runApiScript } from '../support/api-script.js';
import { confirmEmail, registerFreshUser } from '../support/fresh-user.js';
import { loginAsSeedUser, submitPasswordLogin, userMenu } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers } from '../support/seed-users.js';

const PROJECT_KEY = 'WEB';
const QUESTION = 'What did you do?';

// Two people sign in here, each in a browser of their own; the saved session stays alone.
test.use({ storageState: { cookies: [], origins: [] } });

/** Signs in through the api: an authorized client for the preparation. */
async function clientOf(request: APIRequestContext, user: { email: string; password: string }) {
  const login = await request.post('/api/auth/login', {
    data: { email: user.email, password: user.password },
  });
  expect(login.status(), await login.text()).toBe(200);
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { Authorization: `Bearer ${accessToken}` };
  const send = async <T>(method: 'GET' | 'POST' | 'PUT', path: string, data?: unknown) => {
    const response = await request.fetch(`/api${path}`, { method, headers, data });
    expect(response.ok(), `${method} ${path}: ${await response.text()}`).toBe(true);
    return (await response.json()) as T;
  };
  return { send };
}

/**
 * A workspace of its own with a project of two: the seeded owner and a new account. Its standup
 * day of today is open. Returns the path of the day's page and what switches the standup off
 * again: left on, it would post every day for as long as the stand lives.
 */
async function openStandupDay(
  request: APIRequestContext,
  colleague: { email: string; password: string },
): Promise<{ dayPath: string; switchOff: () => Promise<unknown> }> {
  const slug = `std-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const project = `/workspaces/${slug}/projects/${PROJECT_KEY}`;
  const owner = await clientOf(request, seedUsers.owner);
  const joining = await clientOf(request, colleague);

  await owner.send('POST', '/workspaces', { name: `Standup ${slug}`, slug });
  const { token } = await owner.send<{ token: string }>('POST', `/workspaces/${slug}/invites`, {
    role: 'MEMBER',
  });
  await joining.send('POST', '/invites/accept', { token });
  const { id: userId } = await joining.send<{ id: string }>('GET', '/auth/me');
  await owner.send('POST', `/workspaces/${slug}/projects`, { name: 'Website', key: PROJECT_KEY });
  await owner.send('POST', `${project}/members`, { userId });
  const { id: channelId } = await owner.send<{ id: string }>('POST', `${project}/channels`, {
    type: 'PUBLIC',
    name: 'daily',
  });
  const save = (enabled: boolean) =>
    owner.send('PUT', `${project}/standup`, {
      channelId,
      questions: [{ text: QUESTION }],
      localTime: '09:00',
      days: [1, 2, 3, 4, 5, 6, 7],
      tz: 'UTC',
      enabled,
    });
  await save(true);
  // The worker opens it at 09:00.
  runApiScript('prisma/open-standup-day.ts', slug, PROJECT_KEY);
  const { runs } = await owner.send<{ runs: { localDate: string }[] }>(
    'GET',
    `${project}/standup/runs`,
  );
  return {
    dayPath: `${project}/standups/${runs[0]!.localDate}`,
    switchOff: () => save(false),
  };
}

const count = (page: Page, answered: number) =>
  page.getByText(t('project.standupDay.answeredOf', { answered: String(answered), total: '2' }), {
    exact: true,
  });

const names = (page: Page, list: 'answeredList' | 'pendingList') =>
  page
    .getByRole('list', { name: t(`project.standupDay.${list}`), exact: true })
    .getByRole('listitem');

/**
 * UL-374: one person answers the standup, and the page of another who looks at the same day counts
 * them and moves their name to "Answered" without a reload.
 */
test('counts a colleague who answers the standup while the day is open', async ({
  page,
  request,
  browser,
}, testInfo) => {
  const { owner } = seedUsers;
  const colleague = await registerFreshUser(request, 'std');
  await confirmEmail(request, colleague.email);
  const other = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    locale: testInfo.project.use.locale,
    storageState: { cookies: [], origins: [] },
  });
  const { dayPath, switchOff } = await openStandupDay(request, colleague);
  try {
    await loginAsSeedUser(page, owner);
    await page.goto(dayPath);
    await expect(count(page, 0)).toBeVisible();
    await expect(names(page, 'answeredList')).toHaveCount(0);
    await expect(names(page, 'pendingList')).toHaveText([owner.name, colleague.name]);

    const otherPage = await other.newPage();
    await otherPage.goto('/login');
    await submitPasswordLogin(otherPage, colleague);
    await expect(userMenu(otherPage, colleague.name)).toBeVisible();
    await otherPage.goto(dayPath);
    await expect(count(otherPage, 0)).toBeVisible();

    const text = `Closed a task ${randomUUID()}`;
    await otherPage.getByRole('textbox', { name: QUESTION }).fill(text);
    await otherPage
      .getByRole('button', { name: t('project.standupDay.answerForm.send'), exact: true })
      .click();
    await expect(count(otherPage, 1)).toBeVisible();

    // Nobody touches this page: the reply's event makes it read the day again.
    await expect(count(page, 1)).toBeVisible();
    await expect(names(page, 'answeredList')).toHaveText([colleague.name]);
    await expect(names(page, 'pendingList')).toHaveText([owner.name]);
    await expect(page.getByText(text)).toBeVisible();
  } finally {
    await other.close();
    await switchOff();
  }
});

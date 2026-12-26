import { randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Page,
  test,
} from '@playwright/test';
import { runApiScript } from '../support/api-script.js';
import { confirmEmail, registerFreshUser } from '../support/fresh-user.js';
import { loginAsSeedUser, submitPasswordLogin, userMenu } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers } from '../support/seed-users.js';
import { createStandupProject, STANDUP_PROJECT_KEY } from '../support/standup-scenario.js';

const QUESTION = 'What did you do?';

// Two people sign in here, each in a browser of their own; the saved session stays alone.
test.use({ storageState: { cookies: [], origins: [] } });

let switchOff: (() => Promise<unknown>) | undefined;
let other: BrowserContext | undefined;

// A hook, not `finally`: after a test timeout `finally` runs only when the request context is
// already closed, and the stand's worker would go on posting the standup every day.
test.afterEach(async () => {
  try {
    await switchOff?.();
  } finally {
    await other?.close();
    switchOff = undefined;
    other = undefined;
  }
});

/**
 * A project of its own whose standup day of today is open. Returns the path of the day's page.
 */
async function openStandupDay(
  request: APIRequestContext,
  colleague: { email: string; password: string },
): Promise<string> {
  const project = await createStandupProject(request, colleague);
  // Before the standup goes on: a later step here may fail.
  switchOff = project.switchOff;
  await project.save(true, QUESTION);
  // The worker opens it at 09:00.
  runApiScript('prisma/open-standup-day.ts', project.slug, STANDUP_PROJECT_KEY);
  return `${project.path}/standups/${await project.latestDate()}`;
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
  const colleagueContext = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    locale: testInfo.project.use.locale,
    storageState: { cookies: [], origins: [] },
  });
  other = colleagueContext;
  const dayPath = await openStandupDay(request, colleague);
  await loginAsSeedUser(page, owner);
  await page.goto(dayPath);
  await expect(count(page, 0)).toBeVisible();
  await expect(names(page, 'answeredList')).toHaveCount(0);
  await expect(names(page, 'pendingList')).toHaveText([owner.name, colleague.name]);

  const otherPage = await colleagueContext.newPage();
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
});

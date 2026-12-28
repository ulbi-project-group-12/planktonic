import { randomUUID } from 'node:crypto';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { runApiScript } from '../support/api-script.js';
import { confirmEmail, registerFreshUser } from '../support/fresh-user.js';
import { loginAsSeedUser, submitPasswordLogin, userMenu } from '../support/login.js';
import { t } from '../support/messages.js';
import { seedUsers } from '../support/seed-users.js';
import { createStandupProject, STANDUP_PROJECT_KEY } from '../support/standup-scenario.js';

// Two people sign in here, each in a browser of their own; the saved session stays alone. The
// browser is not in UTC, so the zone the form offers by itself is not the one chosen below. A
// locator that matches nothing fails by itself, well before the test's time runs out.
test.use({
  storageState: { cookies: [], origins: [] },
  timezoneId: 'Asia/Tokyo',
  actionTimeout: 10_000,
});

const WEEKDAYS = ['1', '2', '3', '4', '5', '6', '7'] as const;
// The offset in brackets is written differently from one ICU version to another.
const UTC_ZONE = /^UTC \(/;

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

const form = (page: Page) => ({
  enabled: page.getByRole('switch', { name: t('project.standups.enabled'), exact: true }),
  channel: page.getByRole('button', { name: t('project.standups.channel'), exact: true }),
  day: (day: string) =>
    page.getByRole('checkbox', { name: t(`project.standups.weekdays.${day}`), exact: true }),
  time: page.getByLabel(t('project.standups.time'), { exact: true }),
  timeZone: page.getByRole('button', { name: t('project.standups.timeZone'), exact: true }),
  question: (n: number) =>
    page.getByRole('textbox', {
      name: t('project.standups.questionLabel', { n: String(n) }),
      exact: true,
    }),
  removeQuestion: (n: number) =>
    page.getByRole('button', {
      name: t('project.standups.remove', { n: String(n) }),
      exact: true,
    }),
});

/** Opens the day the way a reader finds it: from the history on the standup page. */
async function openDayFromHistory(page: Page, standupsPath: string, dayPath: string) {
  await page.goto(standupsPath);
  const days = page
    .getByRole('region', { name: t('project.standups.history.title'), exact: true })
    .getByRole('link');
  // The project is the test's own: it has this one day.
  await expect(days).toHaveCount(1);
  await days.click();
  // This can be the first visit to the page in the run: `next dev` compiles it before the address
  // changes.
  await expect(page).toHaveURL(dayPath, { timeout: 30_000 });
}

const answeredOne = (page: Page) =>
  page.getByText(t('project.standupDay.answeredOf', { answered: '1', total: '2' }), {
    exact: true,
  });

/**
 * UL-738: a standup configured in the settings form is still there after a reload, and a
 * participant's answer is read from the day in its history.
 */
test('saves the standup settings and keeps an answer in the history', async ({
  page,
  request,
  browser,
}, testInfo) => {
  // Two sign-ins and, when the spec runs first, `next dev` compiling its pages.
  test.slow();
  const colleague = await registerFreshUser(request, 'std');
  await confirmEmail(request, colleague.email);
  const colleagueContext = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    locale: testInfo.project.use.locale,
    storageState: { cookies: [], origins: [] },
  });
  other = colleagueContext;
  const project = await createStandupProject(request, colleague);
  switchOff = project.switchOff;
  const standupsPath = `${project.path}/standups`;
  const channel = `# ${project.channelName}`;
  const question = `What did you do? ${randomUUID()}`;
  const answer = `Closed a task ${randomUUID()}`;
  const settings = form(page);

  await test.step('the owner saves the settings in the form', async () => {
    await loginAsSeedUser(page, seedUsers.owner);
    await page.goto(standupsPath);
    await settings.channel.click();
    await page.getByRole('option', { name: channel, exact: true }).click();
    // A new form has Monday to Friday; all seven, so that CI may run on any day.
    await settings.day('6').check();
    await settings.day('7').check();
    await settings.time.fill('09:00');
    await settings.timeZone.click();
    await page.getByRole('option', { name: UTC_ZONE }).click();
    // One question of the test's own instead of the three offered.
    await settings.removeQuestion(3).click();
    await settings.removeQuestion(2).click();
    await settings.question(1).fill(question);
    await settings.enabled.check();
    await page.getByRole('button', { name: t('common.actions.save'), exact: true }).click();
    await expect(page.getByText(t('project.standups.saved'), { exact: true })).toBeVisible();
  });

  await test.step('the settings survive a reload', async () => {
    await page.reload();
    await expect(settings.enabled).toBeChecked();
    await expect(settings.channel).toHaveText(channel);
    for (const day of WEEKDAYS) await expect(settings.day(day)).toBeChecked();
    await expect(settings.time).toHaveValue('09:00');
    await expect(settings.timeZone).toHaveText(UTC_ZONE);
    await expect(settings.question(1)).toHaveValue(question);
    await expect(settings.question(2)).toHaveCount(0);
  });

  // The worker opens the day at 09:00.
  runApiScript('prisma/open-standup-day.ts', project.slug, STANDUP_PROJECT_KEY);
  // Read once: the date is the standup's own, and midnight UTC may pass meanwhile.
  const dayPath = `${standupsPath}/${await project.latestDate()}`;

  await test.step('the colleague answers the day found in the history', async () => {
    const otherPage = await colleagueContext.newPage();
    await otherPage.goto('/login');
    await submitPasswordLogin(otherPage, colleague);
    await expect(userMenu(otherPage, colleague.name)).toBeVisible();
    await openDayFromHistory(otherPage, standupsPath, dayPath);
    await otherPage.getByRole('textbox', { name: question, exact: true }).fill(answer);
    await otherPage
      .getByRole('button', { name: t('project.standupDay.answerForm.send'), exact: true })
      .click();
    await expect(answeredOne(otherPage)).toBeVisible();
  });

  await test.step('the owner reads the answer from the history', async () => {
    await openDayFromHistory(page, standupsPath, dayPath);
    await expect(answeredOne(page)).toBeVisible();
    await expect(page.getByText(answer)).toBeVisible();
  });
});

import { expect, test, type Page } from '@playwright/test';
import { t } from '../support/messages.js';

// Baselines are made on Linux only (the CI image): other systems draw fonts differently.
test.skip(
  process.platform !== 'linux',
  'Screenshot tests run only on Linux, in the CI image (e2e/README.md, "Screenshot tests")',
);

interface Screen {
  name: string;
  story: string;
  /** Text that shows only once the story's data is on screen. */
  ready: string[];
  /** Shoot one element instead of the whole viewport. */
  element?: string;
  phone?: boolean;
}

// Listed by hand: not every story needs a baseline.
const SCREENS: Screen[] = [
  {
    name: 'message-feed',
    story: 'pages-channelview--default',
    ready: ['Team discussions', 'Мария Соколова', 'документация'],
    phone: true,
  },
  {
    name: 'message-row',
    story: 'entities-messagerow--long',
    ready: ['release-plan.pdf', 'composeReleaseNotes'],
    element: '#storybook-root',
  },
  {
    name: 'sidebar',
    story: 'widgets-appsidebar--active-channel',
    ready: ['Alpha Team', 'Mobile app', 'releases'],
    element: '#storybook-root aside',
  },
  {
    name: 'board',
    story: 'widgets-kanbanboard--with-tasks',
    ready: ['Design the board page', 'Ann Lee'],
    element: '#storybook-root',
  },
  {
    name: 'board-card',
    story: 'entities-task-taskboardcard--blocked',
    ready: ['Show the deadline on the board card'],
    element: '#storybook-root',
  },
  { name: 'login', story: 'pages-loginpage--default', ready: [t('auth.login.passkey.button')] },
  {
    name: 'task-card',
    story: 'pages-taskcard--default',
    ready: ['Add the launch checklist', 'Add the links', 'Ann Lee'],
  },
];

/** The states of the app's font faces that the page has asked for, e.g. `loaded`. */
const FONT_STATE = `document.fonts.ready.then(() =>
  [...new Set([...document.fonts].filter((face) => face.family.includes('Onest')).map((face) => face.status))]
    .filter((status) => status !== 'unloaded')
    .join())`;

async function open(page: Page, story: string, theme: string, locale = 'en'): Promise<void> {
  // A renamed or removed story must fail here, not turn into a picture of Storybook's error page.
  const index = (await (await page.request.get('/index.json')).json()) as {
    entries: Record<string, unknown>;
  };
  expect(Object.keys(index.entries), 'the story id is in Storybook').toContain(story);
  // Before the deadline of every task in the stories, and after their messages.
  await page.clock.setFixedTime(new Date('2026-12-01T12:00:00.000Z'));
  await page.goto(
    `/iframe.html?id=${story}&viewMode=story&globals=theme:${theme};locale:${locale}`,
  );
}

async function settle(page: Page, screen: Screen, theme: string): Promise<void> {
  const root = page.locator('#storybook-root');
  // Visible, not only in the page: a list without a height has its rows but shows none.
  for (const text of screen.ready) await expect(root.getByText(text).first()).toBeVisible();
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('[data-slot="skeleton"]')).toHaveCount(0);
  await expect(root.getByRole('alert')).toHaveCount(0);
  await expect(root).not.toContainText(/could not|failed to/i);
  // Strings: this package has no DOM types.
  await page.evaluate('document.activeElement?.blur()');
  // The app's own font, not a fallback: every face the page asked for has arrived.
  await expect.poll(() => page.evaluate(FONT_STATE)).toBe('loaded');
}

for (const theme of ['light', 'dark']) {
  for (const screen of SCREENS) {
    test(`${screen.name} ${theme}`, async ({ page }) => {
      await open(page, screen.story, theme);
      await settle(page, screen, theme);
      const target = screen.element ? page.locator(screen.element) : page;
      await expect(target).toHaveScreenshot(`${screen.name}-${theme}.png`);
    });
  }
}

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  for (const screen of SCREENS.filter((candidate) => candidate.phone)) {
    test(`${screen.name} phone`, async ({ page }) => {
      await open(page, screen.story, 'light');
      await settle(page, screen, 'light');
      await expect(page).toHaveScreenshot(`${screen.name}-phone.png`);
    });
  }
});

// UL-1104: no picture, only widths. The task card was wider than a 320 px screen, far wider with
// large text, and jsdom cannot measure a layout.
test.describe('narrow', () => {
  test.use({ viewport: { width: 320, height: 640 } });

  const OVERFLOW = 'document.documentElement.scrollWidth - document.documentElement.clientWidth';
  /** Two frames: the layout of the last change is on screen. */
  const PAINTED = 'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))';

  async function openCard(page: Page, story: string, locale: string, percent: number) {
    await open(page, story, 'light', locale);
    const card = page.getByRole('article', { name: 'WEB-12' });
    // The whole card with its own font: a width measured earlier proves nothing.
    await expect(card.locator('time').first()).toBeVisible();
    await expect.poll(() => page.evaluate(FONT_STATE)).toBe('loaded');
    await page.addStyleTag({ content: `html { font-size: ${String(percent)}% !important }` });
    await expect.poll(() => page.evaluate(FONT_STATE)).toBe('loaded');
    await page.evaluate(PAINTED);
    return card;
  }

  // UL-836: a saved deadline must not move what is below it.
  for (const locale of ['en', 'ru']) {
    test(`the card keeps its height in every state of the deadline, ${locale}`, async ({
      page,
    }) => {
      const heights: (number | undefined)[] = [];
      for (const state of ['due-none', 'due-later', 'due-overdue']) {
        await open(page, `pages-taskcard--${state}`, 'light', locale);
        const card = page.getByRole('article', { name: 'WEB-12' });
        await expect(card.locator('input[type="datetime-local"]')).toBeVisible();
        await expect.poll(() => page.evaluate(FONT_STATE)).toBe('loaded');
        await page.addStyleTag({ content: 'html { font-size: 200% !important }' });
        await expect.poll(() => page.evaluate(FONT_STATE)).toBe('loaded');
        await page.evaluate(PAINTED);
        heights.push((await card.boundingBox())?.height);
      }
      expect(heights).toEqual([heights[0], heights[0], heights[0]]);
    });
  }

  for (const locale of ['en', 'ru']) {
    for (const percent of [100, 200]) {
      const at = `${locale} at ${String(percent)}% text`;

      for (const story of ['pages-taskcard--default', 'pages-taskcard--crowded']) {
        test(`${story} ${at} does not scroll sideways`, async ({ page }) => {
          await openCard(page, story, locale, percent);
          expect(await page.evaluate<number>(OVERFLOW)).toBe(0);
        });
      }

      test(`a failed save ${at} stays readable and inside`, async ({ page }) => {
        const card = await openCard(page, 'pages-taskcard--crowded', locale, percent);
        const due = card.locator('input[type="datetime-local"]');
        await due.fill('2027-01-15T12:00');
        await due.press('Enter');
        const text = card.getByRole('alert').locator('[data-slot="alert-description"]');
        await expect(text).toBeVisible();
        await page.evaluate(PAINTED);
        expect(await page.evaluate<number>(OVERFLOW)).toBe(0);
        expect((await text.boundingBox())?.width).toBeGreaterThan(150);
      });
    }
  }
});

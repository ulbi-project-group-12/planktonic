import { expect, test, type Page } from '@playwright/test';
import { t, translator } from '../support/messages.js';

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

// UL-378: no picture either. A second action in the thread's header pushed "Close" out of the panel
// with larger text. All sizes in one test: the page is the same, and a failure names its size.
test.describe('thread header', () => {
  const WIDTHS = [320, 375, 1280];
  const PERCENTS = [100, 125, 150, 200];
  const PAINTED = 'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))';

  async function resize(page: Page, width: number, percent: number) {
    await page.setViewportSize({ width, height: 800 });
    await page.evaluate(`document.documentElement.style.fontSize = '${String(percent)}%'`);
    await expect.poll(() => page.evaluate(FONT_STATE)).toBe('loaded');
    await page.evaluate(PAINTED);
  }

  for (const locale of ['en', 'ru'] as const) {
    const words = translator(locale);
    for (const hasAssistant of [true, false]) {
      test(`every button stays inside, ${locale}, assistant ${String(hasAssistant)}`, async ({
        page,
      }) => {
        const names = [
          words('chat.thread.close'),
          words('project.decisions.save.action'),
          ...(hasAssistant ? [words('task.aiDrafts.open')] : []),
        ];
        const panel = page.getByRole('complementary');
        const close = panel.getByRole('button', { name: names[0] });
        const log = panel.getByRole('log');
        const sizes = WIDTHS.flatMap((width) => PERCENTS.map((percent) => ({ width, percent })));
        // Where the replies begin; the composer below comes with the thread.
        const measure = async () => [await close.boundingBox(), (await log.boundingBox())?.y];

        // Before the thread has come: there are no actions yet (UL-836).
        await open(
          page,
          `pages-threadpanel--loading${hasAssistant ? '' : '-without-assistant'}`,
          'light',
          locale,
        );
        await expect(close).toBeVisible();
        const early = [];
        for (const { width, percent } of sizes) {
          await resize(page, width, percent);
          early.push(await measure());
        }

        await open(
          page,
          `pages-threadpanel--${hasAssistant ? 'default' : 'without-assistant'}`,
          'light',
          locale,
        );
        for (const name of names) await expect(panel.getByRole('button', { name })).toBeVisible();
        for (const [index, { width, percent }] of sizes.entries()) {
          const at = `${String(width)} px at ${String(percent)}%`;
          await resize(page, width, percent);
          const edges = await panel.boundingBox();
          if (!edges) throw new Error('The panel has no box');
          // Inside the panel's padding (1rem), and "Close" in its corner.
          const padding = 0.16 * percent;
          const right = edges.x + edges.width - padding;
          const corner = await close.boundingBox();
          expect((corner?.x ?? 0) + (corner?.width ?? 0), `the corner, ${at}`).toBeCloseTo(
            right,
            0,
          );
          for (const name of names) {
            const button = panel.getByRole('button', { name });
            // `ratio: 1`: all of it, not cut off by the screen.
            await expect(button, `${name}, ${at}`).toBeInViewport({ ratio: 1 });
            const box = await button.boundingBox();
            expect(box?.x, `${name}, ${at}`).toBeGreaterThanOrEqual(edges.x + padding);
            // The words inside their button.
            expect(
              await button.evaluate(
                (node: { scrollWidth: number; clientWidth: number }) =>
                  node.scrollWidth <= node.clientWidth,
              ),
              `${name}, ${at}`,
            ).toBe(true);
          }
          expect(await measure(), `nothing moves, ${at}`).toEqual(early[index]);
        }
      });
    }

    test(`the buttons of the decision form stay inside, ${locale}`, async ({ page }) => {
      await open(page, 'features-savedecision-savedecisiondialog--private-thread', 'light', locale);
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      for (const width of WIDTHS) {
        for (const percent of PERCENTS) {
          await resize(page, width, percent);
          for (const key of ['common.actions.cancel', 'project.decisions.save.submit'] as const) {
            const button = dialog.getByRole('button', { name: words(key) });
            await button.scrollIntoViewIfNeeded();
            await expect(
              button,
              `${key}, ${String(width)} px at ${String(percent)}%`,
            ).toBeInViewport({ ratio: 1 });
          }
        }
      }
    });
  }
});

// UL-378: the list of decisions is read again while it is open, and "Replace" must not move when a
// source is deleted or closed. The story has every state of a message and of a thread, and the cards
// differ in nothing else, so one height means one place of the button.
test.describe('the source of a decision', () => {
  for (const locale of ['en', 'ru'] as const) {
    test(`every state is as tall, ${locale}`, async ({ page }) => {
      await open(page, 'pages-project-decisions--sources', 'light', locale);
      const words = translator(locale);
      const replace = page.getByRole('button', {
        name: words('project.decisions.replace.action'),
      });
      await expect(replace).toHaveCount(6);
      for (const width of [320, 375, 1280]) {
        for (const percent of [100, 150, 200]) {
          await page.setViewportSize({ width, height: 800 });
          await page.evaluate(`document.documentElement.style.fontSize = '${String(percent)}%'`);
          await expect.poll(() => page.evaluate(FONT_STATE)).toBe('loaded');
          // From the top of its card. By kind: the words of the two links may wrap differently.
          const tops = await page
            .getByRole('main')
            .getByRole('listitem')
            .evaluateAll(
              (
                cards: {
                  getBoundingClientRect(): { y: number };
                  querySelector(of: string): { getBoundingClientRect(): { y: number } } | null;
                }[],
              ) =>
                cards.map((card) =>
                  Math.round(
                    (card.querySelector('button')?.getBoundingClientRect().y ?? 0) -
                      card.getBoundingClientRect().y,
                  ),
                ),
            );
          const at = `${String(width)} px at ${String(percent)}%`;
          expect(tops, at).toHaveLength(6);
          for (const kind of [0, 1]) {
            const own = tops.filter((_, index) => index % 2 === kind);
            expect(own, at).toEqual([own[0], own[0], own[0]]);
          }
        }
      }
    });
  }
});

// UL-408: no picture either. The button that asks for a summary must be the same size in every state
// (UL-836), and nothing of the block may scroll sideways with large text on a narrow screen.
test.describe('standup summary', () => {
  test.use({ viewport: { width: 320, height: 640 } });

  const STATES = ['no-summary-yet', 'preparing', 'ready', 'preparing-again', 'read-only'];
  const OVERFLOW = 'document.documentElement.scrollWidth - document.documentElement.clientWidth';

  for (const locale of ['en', 'ru']) {
    for (const percent of [100, 200]) {
      test(`fits and keeps its button, ${locale} at ${String(percent)}% text`, async ({ page }) => {
        const boxes: unknown[] = [];
        for (const state of [...STATES, 'ready-out-of-date', 'failed', 'not-loaded']) {
          await open(page, `pages-standupsummary--${state}`, 'light', locale);
          const heading = page.getByRole('heading', { level: 2 });
          await expect(heading).toBeVisible();
          await page.addStyleTag({ content: `html { font-size: ${String(percent)}% !important }` });
          await expect.poll(() => page.evaluate(FONT_STATE)).toBe('loaded');
          expect(await page.evaluate<number>(OVERFLOW), state).toBe(0);
          if (!STATES.includes(state)) continue;
          // Where the button sits under its heading, also when it is not shown.
          const button = page.locator('section button').first();
          const box = await button.boundingBox();
          const top = (await heading.boundingBox())?.y ?? 0;
          // The status line under it holds two lines, said or not: what follows does not move.
          const line = (await page.locator('section [role="status"]').first().boundingBox())
            ?.height;
          boxes.push({ width: box?.width, height: box?.height, under: (box?.y ?? 0) - top, line });
        }
        expect(boxes).toEqual(boxes.map(() => boxes[0]));
      });
    }
  }
});

import { defineConfig, devices } from '@playwright/test';

// The multi-instance stand (UL-197): two api replicas and the web app behind Traefik, started by
// scripts/e2e-multi.mjs (`pnpm e2e:multi`), which also sets E2E_MULTI_BASE_URL. Playwright starts
// no servers here: the stand is a compose project that is already up.
const baseURL = process.env.E2E_MULTI_BASE_URL ?? 'http://127.0.0.1:58491';

export default defineConfig({
  testDir: './tests',
  testMatch: /\.multi\.spec\.ts/,
  outputDir: './test-results/multi',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  // One shared stand and the fixed seed users: tests run one at a time.
  workers: 1,
  reporter: process.env.CI
    ? [['github'], ['html', { open: 'never', outputFolder: 'playwright-report/multi' }]]
    : [['list'], ['html', { open: 'never', outputFolder: 'playwright-report/multi' }]],
  use: {
    baseURL,
    // Names come from the English catalog (support/messages.ts), as in playwright.config.ts.
    locale: 'en-US',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium-multi',
      testIgnore: /demo-2/,
      use: { ...devices['Desktop Chrome'] },
    },
    // TEMPORARY (UL-335): ten runs of the new spec in CI; removed by the next commit.
    {
      name: 'demo-2-repeat',
      testMatch: /demo-2\.multi\.spec\.ts/,
      repeatEach: 10,
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});

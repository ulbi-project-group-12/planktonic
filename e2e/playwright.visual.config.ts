import { defineConfig, devices } from '@playwright/test';

// Screenshot tests of the key screens (UL-744): `pnpm --filter @app/e2e test:visual`, in CI the
// workflow visual. They shoot the built Storybook (apps/web/storybook-static), so they need no api
// and no database. README.md, "Screenshot tests".
const port = process.env.VISUAL_PORT ?? '6007';
const linux = process.platform === 'linux';
// The list reporter does not print why a test was skipped. Once: the workers load this file too.
if (!linux && process.env.TEST_WORKER_INDEX === undefined) {
  console.log('Screenshot tests are skipped: they run only on Linux (e2e/README.md).');
}

export default defineConfig({
  testDir: './visual',
  outputDir: './test-results/visual',
  snapshotPathTemplate: '{testDir}/__screenshots__/{arg}{ext}',
  // A missing baseline fails: only `--update-snapshots` writes one.
  updateSnapshots: 'none',
  forbidOnly: !!process.env.CI,
  workers: 1,
  retries: 0,
  reporter: process.env.CI
    ? [['github'], ['html', { open: 'never', outputFolder: 'playwright-report/visual' }]]
    : [['list']],
  // Tight on purpose: with the defaults (threshold 0.2) and a share of the picture, all avatars,
  // all input borders or a light tint could disappear unnoticed.
  expect: { toHaveScreenshot: { maxDiffPixels: 30, threshold: 0.05 } },
  use: {
    ...devices['Desktop Chrome'],
    baseURL: `http://127.0.0.1:${port}`,
    viewport: { width: 1280, height: 800 },
    locale: 'en-US',
    timezoneId: 'UTC',
    contextOptions: { reducedMotion: 'reduce' },
    // Nothing but the local server: the api answers come from the stories' own mocks.
    launchOptions: { args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] },
    trace: 'retain-on-failure',
  },
  // Skipped elsewhere, so nothing to serve and no Storybook build needed.
  ...(linux && {
    webServer: {
      command: 'node visual/serve.mjs',
      url: `http://127.0.0.1:${port}/index.json`,
      env: { VISUAL_PORT: port },
    },
  }),
});

import { defineConfig, devices } from '@playwright/test';

const webPort = process.env.E2E_WEB_PORT ?? '3100';
const apiPort = process.env.E2E_API_PORT ?? '3101';
const baseURL = process.env.E2E_BASE_URL ?? `http://127.0.0.1:${webPort}`;
// Reusing a server that already answers on the port is opt-in: a default port taken by another
// local app would otherwise be tested instead of this one. With reuse off, a taken port fails fast.
const reuseExistingServer = process.env.E2E_REUSE_SERVERS === 'true';

// The web server's env in both modes. The Next server reads sign-in availability from this api
// (UL-749). "Suggest tasks" is hidden without the flag (UL-410). The stand has no AI provider: a
// test that asks the assistant answers for it (task-drafts-sign-out.spec.ts).
const webEnv = { API_INTERNAL_URL: `http://127.0.0.1:${apiPort}`, AI_PANEL_ENABLED: 'true' };
// With `E2E_WEB=build` (CI) the app that scripts/e2e.mjs has just built is served, as it ships
// (apps/web/Dockerfile): no page is compiled on its first visit (UL-932).
const webServerProcess =
  process.env.E2E_WEB === 'build'
    ? {
        command: 'node ../apps/web/.next/standalone/apps/web/server.js',
        env: { ...webEnv, NODE_ENV: 'production', HOSTNAME: '127.0.0.1', PORT: webPort },
      }
    : { command: `pnpm --filter @app/web exec next dev -H 127.0.0.1 -p ${webPort}`, env: webEnv };

export default defineConfig({
  testDir: './tests',
  outputDir: './test-results',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  // The stand has one shared database. Parallel workers become useful when more per-test data
  // helpers exist; one worker keeps this first harness deterministic.
  workers: 1,
  reporter: process.env.CI
    ? [['github'], ['html', { open: 'never' }]]
    : [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL,
    // The app picks its language from Accept-Language; tests read their accessible names from the
    // English catalog (support/messages.ts), so every browser context is pinned to English.
    locale: 'en-US',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    // The stand turns Google on with a made-up client id (below), so every visit to the sign-in
    // page asks for Google's script: the name does not resolve, and nothing leaves the stand.
    launchOptions: { args: ['--host-resolver-rules=MAP accounts.google.com ^NOTFOUND'] },
  },
  projects: [
    {
      name: 'setup',
      testMatch: /auth\.setup\.ts/,
    },
    {
      name: 'chromium',
      dependencies: ['setup'],
      testMatch: /\.spec\.ts/,
      // Russian tests run in `chromium-ru`; multi-instance tests need the two-api stand and run
      // only through playwright.multi.config.ts (`pnpm e2e:multi`), and voice tests need a LiveKit
      // server and run only through playwright.voice.config.ts (`pnpm e2e:voice`).
      testIgnore: [/\.ru\.spec\.ts/, /\.multi\.spec\.ts/, /\.voice\.spec\.ts/],
      use: {
        ...devices['Desktop Chrome'],
        storageState: 'playwright/.auth/user.json',
      },
    },
    {
      // The Russian interface (UL-467): the browser asks for Russian, so a guest gets the
      // `messages/ru` catalog; these tests read their names through `translator('ru')`. They
      // register their own users, so they need neither the setup project nor its saved session.
      name: 'chromium-ru',
      testMatch: /\.ru\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        locale: 'ru-RU',
      },
    },
  ],
  webServer: [
    {
      command: 'pnpm --filter @app/api exec nest start',
      url: `http://127.0.0.1:${apiPort}/api/health/ready`,
      timeout: 180_000,
      reuseExistingServer,
      // login-press.spec.ts needs one provider on and one off. The Google id is fake and public by
      // nature (no secret); Apple stays off.
      env: {
        GOOGLE_OAUTH_WEB_CLIENT_ID: 'e2e-fake-client.apps.googleusercontent.com',
        APPLE_SIGNIN_SERVICES_ID: '',
        APPLE_SIGNIN_ANDROID_REDIRECT_URI: '',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    },
    {
      ...webServerProcess,
      url: `http://127.0.0.1:${webPort}/login`,
      timeout: 180_000,
      reuseExistingServer,
      stdout: 'pipe',
      stderr: 'pipe',
    },
    {
      command:
        'pnpm --filter @app/api exec nest start --entryFile worker --path tsconfig.worker-dev.json',
      wait: { stdout: /Worker started/ },
      env: { API_LOG_LEVEL: 'info' },
      timeout: 180_000,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  ],
});

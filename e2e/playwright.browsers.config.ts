import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config.js';

// The main scenarios in the other two engines (UL-743): `pnpm e2e:browsers`, in CI the workflow
// e2e-browsers. The stand and the settings are playwright.config.ts's own.

/** Sign-in, sending a message, the task card. An explicit list: a new spec does not join alone. */
const SPECS = ['auth-flow.spec.ts', 'message-send.spec.ts', 'task-card.spec.ts'];

// Each engine signs in with a setup project of its own, so a CI leg needs one browser installed.
const engines = [
  { name: 'webkit', device: devices['Desktop Safari'] },
  { name: 'firefox', device: devices['Desktop Firefox'] },
];

export default defineConfig({
  ...base,
  // Without the base config's `--host-resolver-rules`: only Chromium knows that argument.
  // No service worker: in WebKit the requests of a page it controls pass by `page.route`, even
  // though public/sw.js has no fetch handler, so a test that drops a request drops nothing. None
  // of these scenarios is about the worker (install and web push).
  // TEMPORARY (UL-743 diagnostics): E2E_SW=allow runs with the worker, to compare.
  use: {
    ...base.use,
    launchOptions: {},
    serviceWorkers: process.env.E2E_SW === 'allow' ? 'allow' : 'block',
  },
  projects: engines.flatMap(({ name, device }) => [
    { name: `setup-${name}`, testMatch: /auth\.setup\.ts/, use: { ...device } },
    {
      name,
      dependencies: [`setup-${name}`],
      testMatch: SPECS,
      use: { ...device, storageState: 'playwright/.auth/user.json' },
    },
  ]),
  // Google sign-in is off, so the sign-in page asks for no script from Google, which nothing here
  // could keep inside the stand.
  webServer: [base.webServer ?? []]
    .flat()
    .map((server) => ({ ...server, env: { ...server.env, GOOGLE_OAUTH_WEB_CLIENT_ID: '' } })),
});

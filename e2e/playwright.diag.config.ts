import { defineConfig, devices } from '@playwright/test';
import browsers from './playwright.browsers.config.js';

// TEMPORARY (UL-743 diagnostics), revert before the final review: tests/sign-out.diag.ts.
export default defineConfig({
  ...browsers,
  reporter: 'list',
  projects: [
    { name: 'webkit', testMatch: /sign-out\.diag\.ts/, use: { ...devices['Desktop Safari'] } },
  ],
});

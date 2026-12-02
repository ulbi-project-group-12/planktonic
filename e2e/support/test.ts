import { test as base } from '@playwright/test';
import { authFile } from './auth-state.js';

/**
 * Test entry point for ordinary authenticated tests. Refresh tokens rotate on every refresh, so a
 * static storage-state file would be valid only for the first test. The harness runs serially for
 * now; after each authenticated test it writes the context's current cookie jar back to the file,
 * keeping the saved seed session valid for the next test. Tests whose subject is login/logout use
 * `@playwright/test` directly and an explicit empty state instead.
 */
export const test = base.extend<{ persistRotatedAuthState: null }>({
  persistRotatedAuthState: [
    async ({ context }, use) => {
      await use(null);
      await context.storageState({ path: authFile });
    },
    { auto: true },
  ],
});

export { expect } from '@playwright/test';

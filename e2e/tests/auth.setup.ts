import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { test as setup } from '@playwright/test';
import { authFile } from '../support/auth-state.js';
import { loginAsSeedUser } from '../support/login.js';
import { seedUsers } from '../support/seed-users.js';

setup('authenticate as a seed user', async ({ page }) => {
  mkdirSync(dirname(authFile), { recursive: true });
  await loginAsSeedUser(page, seedUsers.member);
  await page.context().storageState({ path: authFile });
});

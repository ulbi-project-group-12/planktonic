import { t } from '../support/messages.js';
import { seedWorkspace } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';

test('saved seed session opens a protected page without the login form', async ({ page }) => {
  await page.goto('/workspaces');

  await expect(page).toHaveURL(/\/workspaces/);
  await expect(page.getByRole('heading', { name: t('workspace.list.title') })).toBeVisible();
  await expect(page.getByRole('link', { name: new RegExp(seedWorkspace.name) })).toBeVisible();
});

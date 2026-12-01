import { expect, test } from '../support/test.js';

test('saved seed session opens a protected page without the login form', async ({ page }) => {
  await page.goto('/workspaces');

  await expect(page).toHaveURL(/\/workspaces/);
  await expect(page.getByRole('heading', { name: 'Ваши пространства' })).toBeVisible();
  await expect(page.getByRole('link', { name: /E2E Workspace/ })).toBeVisible();
});

import { expect, type Page } from '@playwright/test';
import type { SeedUser } from './seed-users.js';

/** Signs in through the real form. Callers that reuse this helper still exercise one user path. */
export async function loginAsSeedUser(page: Page, user: SeedUser): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Email', { exact: true }).fill(user.email);
  await page.getByLabel('Пароль', { exact: true }).fill(user.password);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page).toHaveURL(/\/workspaces/);
  await expect(page.getByRole('button', { name: /Меню пользователя/ })).toBeVisible();
}

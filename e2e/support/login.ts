import { expect, type Page } from '@playwright/test';
import { t as english, type Translate } from './messages.js';
import type { SeedUser } from './seed-users.js';

/**
 * Fills and submits the password sign-in form on `/login`. `t` is the catalog of the language the
 * page is in: English by default, `translator('ru')` in the Russian project.
 */
export async function submitPasswordLogin(
  page: Page,
  credentials: { email: string; password: string },
  t: Translate = english,
): Promise<void> {
  await page.getByLabel(t('auth.fields.email'), { exact: true }).fill(credentials.email);
  await page.getByLabel(t('auth.fields.password'), { exact: true }).fill(credentials.password);
  await page.getByRole('button', { name: t('auth.login.form.submit'), exact: true }).click();
}

/** The header's user menu button of a signed-in user. */
export function userMenu(page: Page, name: string, t: Translate = english) {
  return page.getByRole('button', { name: t('layout.header.userMenu.label', { name }) });
}

/** Signs in through the real form. Callers that reuse this helper still exercise one user path. */
export async function loginAsSeedUser(page: Page, user: SeedUser): Promise<void> {
  await page.goto('/login');
  await submitPasswordLogin(page, user);
  await expect(page).toHaveURL(/\/workspaces/);
  await expect(userMenu(page, user.name)).toBeVisible();
}

export async function expectSignedIn(page: Page, name: string): Promise<void> {
  await expect(page).toHaveURL(/\/workspaces\/create/);
  await expect(userMenu(page, name)).toBeVisible();
}

export async function signOut(page: Page, name: string): Promise<void> {
  await userMenu(page, name).click();
  await page.getByRole('menuitem', { name: english('layout.header.userMenu.signOut') }).click();
  await expect(page).toHaveURL(/\/login(?:\?|$)/);
}

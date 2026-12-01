import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

// This test is the explicit check of the login form itself, so it intentionally starts as a
// guest even though the chromium project reuses the seed user's saved state by default.
test.use({ storageState: { cookies: [], origins: [] } });

test('registration, sign-in, protected page and sign-out', async ({ page }) => {
  const id = randomUUID().replaceAll('-', '').slice(0, 12);
  const user = {
    // UserName is limited to 15 characters; 3 + 12 fits exactly.
    name: `E2E${id}`,
    email: `e2e-${id}@users.invalid`,
    password: `e2e-passphrase-${id}`,
  };

  await page.goto('/register');
  await page.getByLabel('Имя', { exact: true }).fill(user.name);
  await page.getByLabel('Email', { exact: true }).fill(user.email);
  await page.getByLabel('Пароль', { exact: true }).fill(user.password);
  await page.getByLabel('Повторите пароль', { exact: true }).fill(user.password);
  await page.getByRole('checkbox', { name: 'Соглашаюсь с условиями использования' }).click();
  await page.getByRole('button', { name: 'Создать аккаунт' }).click();

  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel('Email', { exact: true }).fill(user.email);
  await page.getByLabel('Пароль', { exact: true }).fill(user.password);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();

  await expect(page).toHaveURL(/\/workspaces\/create/);
  await expect(page.getByLabel('Название')).toBeVisible();
  await expect(page.getByRole('button', { name: /Меню пользователя/ })).toBeVisible();

  await page.getByRole('button', { name: /Меню пользователя/ }).click();
  await page.getByRole('menuitem', { name: /Выйти/ }).click();
  await expect(page).toHaveURL(/\/login/);

  await page.goto('/workspaces');
  await expect(page).toHaveURL(/\/login/);
});

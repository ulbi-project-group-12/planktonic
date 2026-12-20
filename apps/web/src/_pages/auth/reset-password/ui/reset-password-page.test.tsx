import { screen, waitFor } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { ResetPasswordPage } from './reset-password-page';

const TOKEN = 'a'.repeat(43);
const PASSWORD = 'correct-horse-battery';

function arriveWithFragment(fragment: string) {
  window.history.replaceState(null, '', `/reset-password${fragment}`);
}

afterEach(() => {
  window.history.replaceState(null, '', '/reset-password');
});

async function fillValid(user: UserEvent) {
  await user.type(await screen.findByLabelText('Новый пароль'), PASSWORD);
  await user.type(screen.getByLabelText('Повторите новый пароль'), PASSWORD);
}

const submit = () => screen.getByRole('button', { name: 'Сбросить пароль' });

describe('ResetPasswordPage', () => {
  it('reads the fragment token, strips it from the address bar and posts the confirm body', async () => {
    let body: unknown;
    server.use(
      http.post('*/api/auth/password-reset/confirm', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ status: 'password_reset' }, { status: 200 });
      }),
    );
    arriveWithFragment(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<ResetPasswordPage />, { locale: 'ru' });

    await fillValid(user);
    // The fragment is gone from the address bar before any submit.
    expect(window.location.hash).toBe('');
    await user.click(submit());

    expect(await screen.findByRole('heading', { name: 'Пароль изменён' })).toBeVisible();
    expect(body).toEqual({ token: TOKEN, password: PASSWORD, confirmPassword: PASSWORD });
    expect(screen.getByRole('link', { name: 'Войти' })).toHaveAttribute('href', '/login');
  });

  it('shows the dead-link state for a missing token and posts nothing', async () => {
    let posts = 0;
    server.use(
      http.post('*/api/auth/password-reset/confirm', () => {
        posts += 1;
        return HttpResponse.json({ status: 'password_reset' }, { status: 200 });
      }),
    );
    arriveWithFragment('');
    renderWithApi(<ResetPasswordPage />, { locale: 'ru' });

    expect(await screen.findByRole('heading', { name: 'Эта ссылка не работает' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Запросить новую ссылку' })).toHaveAttribute(
      'href',
      '/forgot-password',
    );
    expect(screen.queryByLabelText('Новый пароль')).toBeNull();
    expect(posts).toBe(0);
  });

  it('shows the dead-link state for a malformed token and posts nothing', async () => {
    let posts = 0;
    server.use(
      http.post('*/api/auth/password-reset/confirm', () => {
        posts += 1;
        return HttpResponse.json({ status: 'password_reset' }, { status: 200 });
      }),
    );
    arriveWithFragment('#not-a-token');
    renderWithApi(<ResetPasswordPage />, { locale: 'ru' });

    expect(await screen.findByRole('heading', { name: 'Эта ссылка не работает' })).toBeVisible();
    expect(posts).toBe(0);
  });

  it('validates with the contract schema and sends nothing', async () => {
    let posts = 0;
    server.use(
      http.post('*/api/auth/password-reset/confirm', () => {
        posts += 1;
        return HttpResponse.json({ status: 'password_reset' }, { status: 200 });
      }),
    );
    arriveWithFragment(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<ResetPasswordPage />, { locale: 'ru' });

    await user.type(await screen.findByLabelText('Новый пароль'), 'short');
    await user.type(screen.getByLabelText('Повторите новый пароль'), 'other');
    await user.click(submit());

    expect(await screen.findByText('Пароль — не короче 15 символов')).toBeVisible();
    expect(screen.getByText('Пароли не совпадают')).toBeVisible();
    expect(posts).toBe(0);
  });

  it('lands server issues on their fields', async () => {
    server.use(
      http.post('*/api/auth/password-reset/confirm', () =>
        HttpResponse.json(
          {
            statusCode: 400,
            message: 'Validation failed',
            issues: [
              {
                path: 'password',
                code: 'auth.password_compromised',
                message: 'This password is too common or has appeared in a data breach.',
              },
            ],
          },
          { status: 400 },
        ),
      ),
    );
    arriveWithFragment(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<ResetPasswordPage />, { locale: 'ru' });

    await fillValid(user);
    await user.click(submit());

    expect(await screen.findByText(/слишком простой|слишком распространён|утечк/i)).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('switches to the dead-link state on a uniform 410', async () => {
    server.use(
      http.post('*/api/auth/password-reset/confirm', () =>
        HttpResponse.json(
          {
            statusCode: 410,
            code: 'auth.password_reset_invalid',
            message: 'This password reset link is invalid, used or expired.',
          },
          { status: 410 },
        ),
      ),
    );
    arriveWithFragment(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<ResetPasswordPage />, { locale: 'ru' });

    await fillValid(user);
    await user.click(submit());

    expect(await screen.findByRole('heading', { name: 'Эта ссылка не работает' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Запросить новую ссылку' })).toHaveAttribute(
      'href',
      '/forgot-password',
    );
  });

  it('shows the rate-limit alert on a 429 and keeps the typed passwords', async () => {
    server.use(
      http.post('*/api/auth/password-reset/confirm', () =>
        HttpResponse.json(
          {
            statusCode: 429,
            code: 'auth.too_many_password_reset_attempts',
            message: 'Too many password reset attempts. Try again later.',
            retryAfterSeconds: 300,
          },
          { status: 429 },
        ),
      ),
    );
    arriveWithFragment(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<ResetPasswordPage />, { locale: 'ru' });

    await fillValid(user);
    await user.click(submit());

    expect(await screen.findByRole('alert')).toHaveTextContent('Слишком много попыток сброса');
    expect(screen.getByLabelText('Новый пароль')).toHaveValue(PASSWORD);
  });

  it('shows the network error and keeps the typed passwords', async () => {
    server.use(http.post('*/api/auth/password-reset/confirm', () => HttpResponse.error()));
    arriveWithFragment(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<ResetPasswordPage />, { locale: 'ru' });

    await fillValid(user);
    await user.click(submit());

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Не удалось сбросить пароль');
    expect(alert).toHaveTextContent('Проверьте подключение к сети');
    expect(screen.getByLabelText('Новый пароль')).toHaveValue(PASSWORD);
  });

  it('does not sign the user in on success', async () => {
    server.use(
      http.post('*/api/auth/password-reset/confirm', () =>
        HttpResponse.json({ status: 'password_reset' }, { status: 200 }),
      ),
    );
    arriveWithFragment(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<ResetPasswordPage />, { locale: 'ru' });

    await fillValid(user);
    await user.click(submit());
    await screen.findByRole('heading', { name: 'Пароль изменён' });

    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it('has labeled new-password fields with independent visibility buttons', async () => {
    arriveWithFragment(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<ResetPasswordPage />, { locale: 'ru' });

    const password = await screen.findByLabelText('Новый пароль');
    const confirm = screen.getByLabelText('Повторите новый пароль');
    expect(password).toHaveAttribute('autocomplete', 'new-password');
    expect(confirm).toHaveAttribute('autocomplete', 'new-password');
    expect(password).toHaveAttribute('type', 'password');
    expect(confirm).toHaveAttribute('type', 'password');

    await user.click(screen.getByRole('button', { name: 'Показать пароль' }));
    expect(password).toHaveAttribute('type', 'text');
    expect(confirm).toHaveAttribute('type', 'password');
    await user.click(screen.getByRole('button', { name: 'Показать повтор пароля' }));
    expect(confirm).toHaveAttribute('type', 'text');
    await user.click(screen.getByRole('button', { name: 'Скрыть пароль' }));
    expect(password).toHaveAttribute('type', 'password');
  });

  it('keeps the form usable when a second effect pass reads the stripped fragment', async () => {
    server.use(
      http.post('*/api/auth/password-reset/confirm', () =>
        HttpResponse.json({ status: 'password_reset' }, { status: 200 }),
      ),
    );
    arriveWithFragment(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<ResetPasswordPage />, { locale: 'ru' });

    // StrictMode runs the reading effect twice: the form must still be there.
    await waitFor(() => {
      expect(window.location.hash).toBe('');
    });
    expect(await screen.findByLabelText('Новый пароль')).toBeVisible();
    await fillValid(user);
    await user.click(submit());
    expect(await screen.findByRole('heading', { name: 'Пароль изменён' })).toBeVisible();
  });
});

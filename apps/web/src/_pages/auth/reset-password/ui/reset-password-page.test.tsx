import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionStore } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { ResetPasswordPage } from './reset-password-page';

const TOKEN = 'a'.repeat(43);
const NEWER_TOKEN = 'b'.repeat(43);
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

    const title = await screen.findByRole('heading', { name: 'Пароль изменён' });
    expect(title).toBeVisible();
    // The form is gone: the keyboard goes on from the new title, not from the top of the page.
    expect(title).toHaveFocus();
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

    const title = await screen.findByRole('heading', { name: 'Эта ссылка не работает' });
    expect(title).toBeVisible();
    expect(title).toHaveFocus();
    expect(screen.getByRole('link', { name: 'Запросить новую ссылку' })).toHaveAttribute(
      'href',
      '/forgot-password',
    );
    // The answer to a successful reset may have been lost, and this is its retry.
    expect(screen.getByText(/Только что сменили пароль по этой ссылке/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Попробуйте войти' })).toHaveAttribute(
      'href',
      '/login',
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

  it('sends again after a failed request', async () => {
    server.use(
      http.post('*/api/auth/password-reset/confirm', () => HttpResponse.error(), { once: true }),
      http.post('*/api/auth/password-reset/confirm', () =>
        HttpResponse.json({ status: 'password_reset' }, { status: 200 }),
      ),
    );
    arriveWithFragment(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<ResetPasswordPage />, { locale: 'ru' });
    await fillValid(user);
    await user.click(submit());
    await screen.findByRole('alert');

    await user.click(submit());

    expect(await screen.findByRole('heading', { name: 'Пароль изменён' })).toBeVisible();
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

    expect(sessionStore.getState().accessToken).toBeUndefined();
  });

  async function resetAnswering(body: object, locale: 'ru' | 'en' = 'ru') {
    server.use(
      http.post('*/api/auth/password-reset/confirm', () =>
        HttpResponse.json(body, { status: 200 }),
      ),
    );
    arriveWithFragment(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<ResetPasswordPage />, { locale });
    const [password, confirm, button] =
      locale === 'ru'
        ? (['Новый пароль', 'Повторите новый пароль', 'Сбросить пароль'] as const)
        : (['New password', 'Repeat the new password', 'Reset password'] as const);
    await user.type(await screen.findByLabelText(password), PASSWORD);
    await user.type(screen.getByLabelText(confirm), PASSWORD);
    await user.click(screen.getByRole('button', { name: button }));
    await screen.findByRole('heading', {
      name: locale === 'ru' ? 'Пароль изменён' : 'Password changed',
    });
  }

  it.each([
    [
      'ru',
      'Эти способы входа в аккаунт не изменились: 2 ключа доступа; GitHub. Удалите в настройках аккаунта те, которые не узнаёте.',
    ],
    [
      'en',
      'These ways into the account were not changed: 2 passkeys; GitHub. Remove any you do not recognise in the account settings.',
    ],
  ] as const)('names what still opens the account in %s', async (locale, words) => {
    const remaining = { passkeys: 2, linked: ['github'] };
    await resetAnswering({ status: 'password_reset', remaining }, locale);
    expect(screen.getByText(words)).toBeVisible();
    // The title keeps the focus: the sentence is what comes next in reading order.
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
  });

  it('promises no removal of Google and shows an unknown provider by its id', async () => {
    const remaining = { passkeys: 0, linked: ['google', 'some-new-provider'] };
    await resetAnswering({ status: 'password_reset', remaining }, 'en');
    expect(screen.getByText(/not changed: Google; some-new-provider\./)).toHaveTextContent(
      'Google, some-new-provider sign-in cannot be removed in the settings yet: check the security of those accounts.',
    );
    expect(screen.queryByText(/Remove any you do not recognise/)).toBeNull();
  });

  it.each([
    ['en', ['google'], 'check the security of that account.'],
    ['en', ['apple', 'google'], 'check the security of those accounts.'],
    ['ru', ['google'], 'проверьте безопасность этого аккаунта.'],
    ['ru', ['apple', 'google'], 'проверьте безопасность этих аккаунтов.'],
  ] as const)('speaks of the accounts in %s: %j', async (locale, linked, words) => {
    const remaining = { passkeys: 0, linked };
    await resetAnswering({ status: 'password_reset', remaining }, locale);
    expect(screen.getByText((text) => text.endsWith(words))).toBeVisible();
  });

  it.each([
    ['an account with nothing else', { passkeys: 0, linked: [] }],
    ['an api of before UL-918', undefined],
  ])('says nothing more for %s', async (_, remaining) => {
    await resetAnswering({ status: 'password_reset', remaining });
    expect(screen.queryByText(/способы входа/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Войти' })).toBeVisible();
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
    // StrictMode runs the reading effect twice: the form must still be there.
    // As the root: a nested <StrictMode> does not repeat effects on the first mount.
    renderWithApi(<ResetPasswordPage />, { locale: 'ru', reactStrictMode: true });

    expect(window.location.hash).toBe('');
    expect(await screen.findByLabelText('Новый пароль')).toBeVisible();
    await fillValid(user);
    await user.click(submit());
    expect(await screen.findByRole('heading', { name: 'Пароль изменён' })).toBeVisible();
  });

  /** A link pasted into the same tab: the fragment changes, the page does not load again. */
  function openLinkInSameTab(fragment: string) {
    act(() => {
      arriveWithFragment(fragment);
      fireEvent(window, new HashChangeEvent('hashchange'));
    });
  }

  it('reads a newer link opened in the same tab and keeps it when the fragment is cleaned', async () => {
    const tokens: unknown[] = [];
    server.use(
      http.post('*/api/auth/password-reset/confirm', async ({ request }) => {
        tokens.push(((await request.json()) as { token: string }).token);
        return HttpResponse.json({ status: 'password_reset' }, { status: 200 });
      }),
    );
    arriveWithFragment('#not-a-token');
    const user = userEvent.setup();
    renderWithApi(<ResetPasswordPage />, { locale: 'ru' });
    expect(await screen.findByRole('heading', { name: 'Эта ссылка не работает' })).toBeVisible();

    openLinkInSameTab(`#${NEWER_TOKEN}`);
    expect(window.location.hash).toBe('');
    openLinkInSameTab('');

    await fillValid(user);
    await user.click(submit());
    expect(await screen.findByRole('heading', { name: 'Пароль изменён' })).toBeVisible();
    expect(tokens).toEqual([NEWER_TOKEN]);
  });

  it.each([
    [
      'refused',
      410,
      { statusCode: 410, code: 'auth.password_reset_invalid', message: 'Invalid link' },
    ],
    ['accepted', 200, { status: 'password_reset' }],
  ])('keeps the form of a newer link when the previous one is %s late', async (_, status, body) => {
    const asked = Promise.withResolvers<undefined>();
    const answer = Promise.withResolvers<undefined>();
    server.use(
      http.post('*/api/auth/password-reset/confirm', async () => {
        asked.resolve(undefined);
        await answer.promise;
        return HttpResponse.json(body, { status });
      }),
    );
    arriveWithFragment(`#${TOKEN}`);
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<ResetPasswordPage />, { locale: 'ru' });
    await fillValid(user);
    await user.click(submit());
    await asked.promise;
    const [confirm] = queryClient.getMutationCache().getAll();

    openLinkInSameTab(`#${NEWER_TOKEN}`);
    expect(screen.getByLabelText('Новый пароль')).toHaveValue('');
    // Only now does the answer about the previous link arrive; the page has handled it once the
    // mutation has settled and its callbacks have run.
    answer.resolve(undefined);
    await waitFor(() => {
      expect(confirm?.state.status).toBe(status === 200 ? 'success' : 'error');
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(screen.getByLabelText('Новый пароль')).toHaveValue('');
    expect(screen.getByRole('heading', { name: 'Выберите новый пароль' })).toBeVisible();
  });

  it('posts once when the form is submitted twice in a row', async () => {
    let posts = 0;
    server.use(
      http.post('*/api/auth/password-reset/confirm', () => {
        posts += 1;
        // As the api answers: the token is spent by the first request.
        return posts === 1
          ? HttpResponse.json({ status: 'password_reset' }, { status: 200 })
          : HttpResponse.json(
              { statusCode: 410, code: 'auth.password_reset_invalid', message: 'Invalid link' },
              { status: 410 },
            );
      }),
    );
    arriveWithFragment(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<ResetPasswordPage />, { locale: 'ru' });
    await fillValid(user);

    // Both events land before React renders the button as loading.
    const form = submit().closest('form')!;
    act(() => {
      form.requestSubmit();
      form.requestSubmit();
    });

    expect(await screen.findByRole('heading', { name: 'Пароль изменён' })).toBeVisible();
    expect(posts).toBe(1);
  });
});

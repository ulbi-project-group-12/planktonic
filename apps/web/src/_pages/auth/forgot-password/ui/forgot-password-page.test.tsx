import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { ForgotPasswordPage } from './forgot-password-page';

const EMAIL = 'ada@example.com';

async function fillAndSubmit(locale: 'en' | 'ru', email = EMAIL) {
  const user = userEvent.setup();
  renderWithApi(<ForgotPasswordPage />, { locale });
  await user.type(screen.getByLabelText('Email'), email);
  await user.click(
    screen.getByRole('button', {
      name: locale === 'ru' ? 'Отправить ссылку' : 'Send reset link',
    }),
  );
  return user;
}

describe('ForgotPasswordPage', () => {
  it('sends only the trimmed email and shows the uniform sent state with the ttl', async () => {
    let body: unknown;
    server.use(
      http.post('*/api/auth/password-reset/request', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ expiresInMinutes: 30 }, { status: 202 });
      }),
    );
    await fillAndSubmit('ru', `  ${EMAIL}  `);

    expect(await screen.findByRole('heading', { name: 'Проверьте почту' })).toBeVisible();
    expect(body).toEqual({ email: EMAIL });
    const subtitle = screen.getByText(
      (_, element) =>
        element?.tagName === 'P' && element.textContent.includes('принадлежит аккаунту'),
    );
    expect(subtitle).toHaveTextContent('действует 30 мин.');
    expect(screen.getByText(EMAIL)).toBeVisible();
    // The page does not confirm the account exists: no "registered" or "not found" wording.
    expect(screen.queryByText(/не зарегистрирован/)).toBeNull();
    // Nor that a letter was sent: the api only accepted the request.
    expect(subtitle).not.toHaveTextContent('отправили');
    expect(screen.getByText(/запросите ссылку ещё раз/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Вернуться ко входу' })).toHaveAttribute(
      'href',
      '/login',
    );
  });

  it('speaks English in English', async () => {
    server.use(
      http.post('*/api/auth/password-reset/request', () =>
        HttpResponse.json({ expiresInMinutes: 30 }, { status: 202 }),
      ),
    );
    await fillAndSubmit('en');

    expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeVisible();
    expect(
      screen.getByText(
        (_, element) =>
          element?.tagName === 'P' && element.textContent.includes(`If ${EMAIL} belongs`),
      ),
    ).toHaveTextContent('The link works once, for 30 minutes.');
  });

  it('shows the localized error for an invalid email and sends nothing', async () => {
    let posts = 0;
    server.use(
      http.post('*/api/auth/password-reset/request', () => {
        posts += 1;
        return HttpResponse.json({ expiresInMinutes: 30 }, { status: 202 });
      }),
    );
    await fillAndSubmit('ru', 'not-an-email');

    expect(await screen.findByText('Введите корректный email')).toBeVisible();
    expect(posts).toBe(0);
  });

  it('lands a 400 email issue next to the field', async () => {
    server.use(
      http.post('*/api/auth/password-reset/request', () =>
        HttpResponse.json(
          {
            statusCode: 400,
            message: 'Validation failed',
            issues: [{ path: 'email', message: 'Enter a valid email' }],
          },
          { status: 400 },
        ),
      ),
    );
    await fillAndSubmit('ru');

    expect(await screen.findByText('Enter a valid email')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows the rate-limit alert for a 429', async () => {
    server.use(
      http.post('*/api/auth/password-reset/request', () =>
        HttpResponse.json(
          {
            statusCode: 429,
            code: 'auth.too_many_password_reset_requests',
            message: 'Too many password reset emails requested. Try again later.',
            retryAfterSeconds: 300,
          },
          { status: 429 },
        ),
      ),
    );
    await fillAndSubmit('ru');

    expect(await screen.findByRole('alert')).toHaveTextContent('Слишком много писем запрошено');
    // The typed address is not lost.
    expect(screen.getByLabelText('Email')).toHaveValue(EMAIL);
  });

  it.each([
    [
      'ru',
      'auth.password_reset_unavailable',
      'Сброс пароля сейчас недоступен. Войдите другим способом или обратитесь в поддержку.',
    ],
    [
      'en',
      'service.unavailable',
      'Password reset isn’t available right now. Try another way to sign in or contact support.',
    ],
  ] as const)('explains a 503 and keeps the typed email (%s, %s)', async (locale, code, text) => {
    server.use(
      http.post('*/api/auth/password-reset/request', () =>
        HttpResponse.json({ statusCode: 503, code, message: 'Unavailable' }, { status: 503 }),
      ),
    );
    await fillAndSubmit(locale);

    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(screen.getByLabelText('Email')).toHaveValue(EMAIL);
  });

  it('asks for one letter when the form is submitted twice in a row', async () => {
    let posts = 0;
    const asked = Promise.withResolvers<undefined>();
    const answer = Promise.withResolvers<undefined>();
    server.use(
      http.post('*/api/auth/password-reset/request', async () => {
        posts += 1;
        asked.resolve(undefined);
        await answer.promise;
        return HttpResponse.json({ expiresInMinutes: 30 }, { status: 202 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<ForgotPasswordPage />, { locale: 'en' });
    await user.type(screen.getByLabelText('Email'), EMAIL);
    const form = screen.getByRole('button', { name: 'Send reset link' }).closest('form')!;
    act(() => {
      form.requestSubmit();
      form.requestSubmit();
    });
    await act(() => asked.promise);
    // The ignored submit has ended, the request has not: the button still shows it.
    expect(screen.getByRole('button', { name: 'Send reset link' })).toBeDisabled();
    answer.resolve(undefined);

    expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeVisible();
    expect(posts).toBe(1);
  });

  it('sends again after a failed request', async () => {
    server.use(
      http.post('*/api/auth/password-reset/request', () => HttpResponse.error(), { once: true }),
      http.post('*/api/auth/password-reset/request', () =>
        HttpResponse.json({ expiresInMinutes: 30 }, { status: 202 }),
      ),
    );
    const user = await fillAndSubmit('en');
    await screen.findByRole('alert');

    await user.click(screen.getByRole('button', { name: 'Send reset link' }));

    expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeVisible();
  });

  it('shows the network error and keeps the typed email', async () => {
    server.use(http.post('*/api/auth/password-reset/request', () => HttpResponse.error()));
    await fillAndSubmit('ru');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Не удалось отправить письмо');
    expect(alert).toHaveTextContent('Проверьте подключение к сети');
    expect(screen.getByLabelText('Email')).toHaveValue(EMAIL);
  });

  it('has an accessible email field and a keyboard-reachable submit', () => {
    renderWithApi(<ForgotPasswordPage />, { locale: 'en' });

    const email = screen.getByLabelText('Email');
    expect(email).toHaveAttribute('type', 'email');
    expect(email).toHaveAttribute('autocomplete', 'email');
    expect(screen.getByRole('button', { name: 'Send reset link' })).toBeEnabled();
    expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute('href', '/login');
  });
});

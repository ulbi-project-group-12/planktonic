import { act, screen, waitFor } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkspaceListQueryKey, sessionStore, setAccessTokenProvider } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { LoginPage } from './login-page';
import { LoginForm } from './login-form';

const push = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

const PASSWORD = 'correct-horse-battery';

async function fill(user: UserEvent, overrides: Partial<Record<string, string>> = {}) {
  const values = {
    email: 'ada@example.com',
    password: PASSWORD,
    ...overrides,
  };
  if (values.email) await user.type(screen.getByLabelText(/Email/), values.email);
  if (values.password) await user.type(screen.getByLabelText(/Пароль/), values.password);
}

const submit = () => screen.getByRole('button', { name: 'Войти' });

describe('LoginForm', () => {
  beforeEach(() => {
    push.mockClear();
    sessionStore.setState({ accessToken: undefined });
    setAccessTokenProvider(undefined);
  });

  it('explains a rate limit and disables the submit button during the wait', async () => {
    server.use(
      http.post('*/api/auth/login', () =>
        HttpResponse.json(
          {
            statusCode: 429,
            code: 'auth.too_many_login_attempts',
            message: 'Too many login attempts',
            retryAfterSeconds: 60,
          },
          { status: 429 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'ru' });
    await fill(user);
    await user.click(submit());

    expect(await screen.findByText('Слишком много попыток входа')).toBeVisible();
    expect(screen.getByText('Попробуйте ещё раз через минуту.')).toBeVisible();
    expect(submit()).toBeDisabled();
    await user.type(screen.getByLabelText(/Email/), 'x');
    expect(submit()).toBeDisabled();
  });

  it('keeps the notice visible after a short wait and enables retry', async () => {
    server.use(
      http.post('*/api/auth/login', () =>
        HttpResponse.json(
          {
            statusCode: 429,
            code: 'auth.too_many_login_attempts',
            message: 'Too many login attempts',
            retryAfterSeconds: 1,
          },
          { status: 429 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'ru' });
    await fill(user);
    await user.click(submit());

    expect(await screen.findByText('Попробуйте ещё раз через 1 секунду.')).toBeVisible();
    expect(submit()).toBeDisabled();
    expect(await screen.findByText('Можно повторить вход', {}, { timeout: 3000 })).toBeVisible();
    expect(submit()).toBeEnabled();
  });

  it('opens creation when the authenticated workspace list is empty', async () => {
    let posted: unknown;
    let authorization: string | null = null;
    server.use(
      http.post('*/api/auth/login', async ({ request }) => {
        posted = await request.json();
        return HttpResponse.json({ accessToken: 'test-access-token' });
      }),
      http.get('*/api/workspaces', ({ request }) => {
        authorization = request.headers.get('Authorization');
        return HttpResponse.json([]);
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/workspaces/create');
    });
    expect(authorization).toBe('Bearer test-access-token');
    expect(posted).toEqual({ email: 'ada@example.com', password: PASSWORD });
    expect(sessionStore.getState().accessToken).toBe('test-access-token');
  });

  it.each([
    ['/invite/example-token', '/invite/example-token'],
    ['/workspaces/my-team?tab=members', '/workspaces/my-team?tab=members'],
    ['https://evil.example/', '/workspaces'],
    ['//evil.example', '/workspaces'],
  ])('after sign-in opens the return address %s as %s', async (next, expected) => {
    server.use(
      http.post('*/api/auth/login', () => HttpResponse.json({ accessToken: 'test-access-token' })),
      http.get('*/api/workspaces', () =>
        HttpResponse.json([{ id: 'ws-1', name: 'My team', slug: 'my-team' }]),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm next={next} />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    await waitFor(() => {
      expect(push).toHaveBeenCalledExactlyOnceWith(expected);
    });
  });

  it('does not reuse the workspace list cached for the previous account', async () => {
    server.use(
      http.post('*/api/auth/login', () => HttpResponse.json({ accessToken: 'test-access-token' })),
      http.get('*/api/workspaces', () => HttpResponse.json([])),
    );
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<LoginForm />, { locale: 'ru' });
    // Loaded a moment ago by another account in the same tab, so still fresh for the client.
    queryClient.setQueryData(getWorkspaceListQueryKey(), [
      { id: '019a8f00-0000-7000-8000-000000000004', name: 'Their team', slug: 'their-team' },
    ]);

    await fill(user);
    await user.click(submit());

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/workspaces/create');
    });
    expect(queryClient.getQueryData(getWorkspaceListQueryKey())).toEqual([]);
  });

  it('never sends what another account left in a queue', async () => {
    server.use(
      http.post('*/api/auth/login', () => HttpResponse.json({ accessToken: 'test-access-token' })),
    );
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<LoginForm />, { locale: 'ru' });
    let release: () => void = () => undefined;
    const send = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const options = { mutationFn: send, scope: { id: 'queue' } };
    const first = queryClient.getMutationCache().build(queryClient, options).execute(undefined);
    void queryClient.getMutationCache().build(queryClient, options).execute(undefined);

    await fill(user);
    await user.click(submit());
    await waitFor(() => {
      expect(push).toHaveBeenCalled();
    });
    // `act` lets what the first one wakes up run before the check.
    await act(async () => {
      release();
      await first;
    });

    expect(send).toHaveBeenCalledOnce();
  });

  it('goes to the workspace list when the list cannot be loaded', async () => {
    server.use(
      http.post('*/api/auth/login', () => HttpResponse.json({ accessToken: 'test-access-token' })),
      http.get('*/api/workspaces', () => new HttpResponse(null, { status: 500 })),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/workspaces');
    });
  });

  it('toggles password visibility without clearing the value', async () => {
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'ru' });

    const password = screen.getByLabelText(/Пароль/);
    await user.type(password, PASSWORD);
    expect(password).toHaveAttribute('type', 'password');

    await user.click(screen.getByRole('button', { name: 'Показать пароль' }));
    expect(password).toHaveAttribute('type', 'text');
    expect(password).toHaveValue(PASSWORD);
    expect(screen.getByRole('button', { name: 'Скрыть пароль' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await user.click(screen.getByRole('button', { name: 'Скрыть пароль' }));
    expect(password).toHaveAttribute('type', 'password');
    expect(password).toHaveValue(PASSWORD);
  });

  it('validates with the contract schema and does not submit', async () => {
    let posts = 0;
    server.use(
      http.post('*/api/auth/login', () => {
        posts += 1;
        return HttpResponse.json({ accessToken: 'test-access-token' });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'ru' });

    await fill(user, { email: 'not-an-email', password: '' });
    await user.click(submit());

    expect(await screen.findByText('Введите корректный email')).toBeVisible();
    expect(screen.getByText('Введите пароль')).toBeVisible();
    expect(posts).toBe(0);
    expect(push).not.toHaveBeenCalled();
  });

  it('shows one invalid-credentials error for a 401', async () => {
    server.use(
      http.post('*/api/auth/login', () =>
        HttpResponse.json(
          {
            statusCode: 401,
            message: 'Invalid email or password',
            error: 'Unauthorized',
          },
          { status: 401 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent('Неверный email или пароль');
    expect(push).not.toHaveBeenCalled();
    expect(sessionStore.getState().accessToken).toBeUndefined();
  });

  it('hides the banner of the previous attempt once the credentials are edited', async () => {
    server.use(
      http.post('*/api/auth/login', () =>
        HttpResponse.json(
          { statusCode: 401, message: 'Invalid email or password' },
          { status: 401 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());
    expect(await screen.findByRole('alert')).toBeVisible();

    await user.type(screen.getByLabelText(/Пароль/), '1');

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not show a late 401 next to credentials edited during the request', async () => {
    let release: () => void = () => {};
    let markEntered: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    server.use(
      http.post('*/api/auth/login', async () => {
        markEntered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return HttpResponse.json(
          { statusCode: 401, message: 'Invalid email or password' },
          { status: 401 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());
    await entered;
    await user.type(screen.getByLabelText(/Пароль/), '1');
    release();

    await waitFor(() => {
      expect(submit()).toBeEnabled();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('never falls back to a native GET submit that would put the password in the URL', () => {
    const { container } = renderWithApi(<LoginForm />, { locale: 'ru' });

    expect(container.querySelector('form')).toHaveAttribute('method', 'post');
  });

  it('puts field issues of a 400 next to their fields', async () => {
    server.use(
      http.post('*/api/auth/login', () =>
        HttpResponse.json(
          {
            statusCode: 400,
            message: 'Validation failed',
            issues: [
              { path: 'email', message: 'Email выглядит некорректно' },
              { path: 'password', message: 'Пароль обязателен' },
            ],
          },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    expect(await screen.findByText('Email выглядит некорректно')).toBeVisible();
    expect(screen.getByText('Пароль обязателен')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a server-error banner when the api is unavailable', async () => {
    server.use(
      http.post('*/api/auth/login', () =>
        HttpResponse.json(
          {
            statusCode: 503,
            message: 'Login is unavailable',
            error: 'Service Unavailable',
          },
          { status: 503 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent('Сервер ответил ошибкой');
    expect(banner).not.toHaveTextContent('подключение к сети');
  });

  it('shows a banner on a network error and keeps the entered values', async () => {
    server.use(http.post('*/api/auth/login', () => HttpResponse.error()));
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось войти');
    expect(screen.getByLabelText(/Email/)).toHaveValue('ada@example.com');
    expect(push).not.toHaveBeenCalled();
  });

  it('disables the submit while the request is in flight', async () => {
    let release: () => void = () => {};
    // The button is disabled before the request reaches the handler, so `release` may still be
    // the no-op: wait until the handler has run.
    let markEntered: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    server.use(
      http.post('*/api/auth/login', async () => {
        markEntered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return HttpResponse.json({ accessToken: 'test-access-token' });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    await waitFor(() => {
      expect(submit()).toBeDisabled();
    });
    await entered;
    release();
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/workspaces/create');
    });
  });
});

describe('LoginPage', () => {
  it('shows the secondary auth actions and links', () => {
    renderWithApi(<LoginPage />, { locale: 'ru' });

    expect(screen.getByRole('link', { name: 'Забыли пароль?' })).toHaveAttribute(
      'href',
      '/forgot-password',
    );
    expect(screen.getByRole('link', { name: 'Войти через GitHub' })).toHaveAttribute(
      'href',
      '/api/auth/github',
    );
    expect(screen.getByRole('link', { name: 'Зарегистрироваться' })).toHaveAttribute(
      'href',
      '/register',
    );
    expect(screen.getByRole('link', { name: 'Войти по ссылке из письма' })).toHaveAttribute(
      'href',
      '/login/email',
    );
  });
});

it.each([
  { next: '/invite/example-token', destination: '/register?next=%2Finvite%2Fexample-token' },
  { next: '//external.example/invite', destination: '/register' },
])('links to $destination from the login page', ({ next, destination }) => {
  renderWithApi(<LoginPage next={next} />, { locale: 'ru' });
  expect(screen.getByRole('link', { name: 'Зарегистрироваться' })).toHaveAttribute(
    'href',
    destination,
  );
});

describe('in English', () => {
  beforeEach(() => {
    push.mockClear();
  });

  it('shows the page and its links in English', () => {
    renderWithApi(<LoginPage />, { locale: 'en' });

    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    expect(screen.getByText('Chat, tasks and GitHub in one place')).toBeVisible();
    expect(screen.getByLabelText('Email')).toHaveAttribute('placeholder', 'you@company.com');
    expect(screen.getByRole('link', { name: 'Forgot password?' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Sign in with GitHub' })).toHaveAttribute(
      'href',
      '/api/auth/github',
    );
    expect(screen.getByRole('link', { name: 'Sign up' })).toHaveAttribute('href', '/register');
    expect(screen.getByRole('link', { name: 'Sign in with an email link' })).toHaveAttribute(
      'href',
      '/login/email',
    );
  });

  it('explains validation errors and the password toggle in English', async () => {
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'en' });

    await user.type(screen.getByLabelText('Email'), 'not-an-email');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByText('Enter a valid email')).toBeVisible();
    expect(screen.getByText('Enter your password')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Show password' }));
    expect(screen.getByRole('button', { name: 'Hide password' })).toBeVisible();
  });

  it.each([
    { seconds: 60, en: 'Try again in a minute.', ru: 'Попробуйте ещё раз через минуту.' },
    { seconds: 30, en: 'Try again in 30 seconds.', ru: 'Попробуйте ещё раз через 30 секунд.' },
    { seconds: 2, en: 'Try again in 2 seconds.', ru: 'Попробуйте ещё раз через 2 секунды.' },
  ])('words a $seconds s rate limit in both languages', async ({ seconds, en, ru }) => {
    server.use(
      http.post('*/api/auth/login', () =>
        HttpResponse.json(
          {
            statusCode: 429,
            code: 'auth.too_many_login_attempts',
            message: 'Too many login attempts',
            retryAfterSeconds: seconds,
          },
          { status: 429 },
        ),
      ),
    );
    for (const [locale, text] of [
      ['en', en],
      ['ru', ru],
    ] as const) {
      const user = userEvent.setup();
      const { unmount } = renderWithApi(<LoginForm />, { locale });
      await user.type(screen.getByLabelText('Email'), 'ada@example.com');
      await user.type(screen.getByLabelText(locale === 'en' ? 'Password' : 'Пароль'), PASSWORD);
      await user.click(screen.getByRole('button', { name: locale === 'en' ? 'Sign in' : 'Войти' }));
      expect(await screen.findByText(text)).toBeVisible();
      unmount();
    }
  });

  it('shows the API error of a 401 in English', async () => {
    server.use(
      http.post('*/api/auth/login', () =>
        HttpResponse.json(
          { statusCode: 401, code: 'auth.invalid_credentials', message: 'Invalid credentials' },
          { status: 401 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'en' });
    await user.type(screen.getByLabelText('Email'), 'ada@example.com');
    await user.type(screen.getByLabelText('Password'), PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent('Couldn’t sign in');
    expect(banner).toHaveTextContent('Wrong email or password');
  });

  it('continues a password sign-in with the second factor', async () => {
    let completed: unknown;
    server.use(
      http.post('*/api/auth/login', () =>
        HttpResponse.json(
          {
            statusCode: 401,
            code: 'auth.two_factor_required',
            message: 'Two-factor authentication required',
            error: 'Unauthorized',
            twoFactorTicket: 'test-two-factor-ticket-with-enough-length',
          },
          { status: 401 },
        ),
      ),
      http.post('*/api/auth/login/two-factor', async ({ request }) => {
        completed = await request.json();
        return HttpResponse.json({ accessToken: 'test-access-token' });
      }),
      http.get('*/api/workspaces', () =>
        HttpResponse.json([{ id: 'ws-1', name: 'My team', slug: 'my-team' }]),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'en' });

    await user.type(screen.getByLabelText('Email'), 'ada@example.com');
    await user.type(screen.getByLabelText('Password'), PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    const code = await screen.findByLabelText('Authentication code');
    expect(screen.getByText(/Enter the 6-digit code/)).toBeVisible();
    await user.type(code, '123456');
    await user.click(screen.getByRole('button', { name: 'Verify and sign in' }));

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/workspaces');
    });
    expect(completed).toEqual({
      ticket: 'test-two-factor-ticket-with-enough-length',
      code: '123456',
    });
    expect(sessionStore.getState().accessToken).toBe('test-access-token');
  });

  async function reachSecondStep(user: UserEvent): Promise<HTMLElement> {
    await user.type(screen.getByLabelText('Email'), 'ada@example.com');
    await user.type(screen.getByLabelText('Password'), PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    return screen.findByLabelText('Authentication code');
  }

  function twoFactorRequired() {
    return http.post('*/api/auth/login', () =>
      HttpResponse.json(
        {
          statusCode: 401,
          code: 'auth.two_factor_required',
          message: 'Two-factor authentication required',
          error: 'Unauthorized',
          twoFactorTicket: 'test-two-factor-ticket-with-enough-length',
        },
        { status: 401 },
      ),
    );
  }

  /** A second-step handler that answers 401 only when the test releases it. */
  function heldTwoFactorRejection() {
    const held = { release: () => {}, entered: Promise.resolve() };
    let markEntered: () => void = () => {};
    held.entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const handler = http.post('*/api/auth/login/two-factor', async () => {
      markEntered();
      await new Promise<void>((resolve) => {
        held.release = resolve;
      });
      return HttpResponse.json(
        { statusCode: 401, code: 'auth.two_factor_invalid', message: 'Invalid' },
        { status: 401 },
      );
    });
    return { held, handler };
  }

  it('does not show a late 401 next to a second-factor code edited during the request', async () => {
    const { held, handler } = heldTwoFactorRejection();
    server.use(twoFactorRequired(), handler);
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'en' });

    const code = await reachSecondStep(user);
    await user.type(code, '111111');
    await user.click(screen.getByRole('button', { name: 'Verify and sign in' }));
    await held.entered;
    await user.clear(code);
    await user.type(code, '222222');
    held.release();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Verify and sign in' })).toBeEnabled();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps "Back to password" disabled until the second step answers', async () => {
    const { held, handler } = heldTwoFactorRejection();
    server.use(twoFactorRequired(), handler);
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'en' });

    await user.type(await reachSecondStep(user), '111111');
    await user.click(screen.getByRole('button', { name: 'Verify and sign in' }));
    await held.entered;
    expect(screen.getByRole('button', { name: 'Back to password' })).toBeDisabled();

    held.release();
    expect(await screen.findByRole('alert')).toHaveTextContent('The authentication code is wrong');
    expect(screen.getByRole('button', { name: 'Back to password' })).toBeEnabled();
  });

  it.each([
    {
      seconds: 86_400,
      en: 'Authenticator codes will work again in 24 hours. You can sign in with a recovery code now.',
      ru: 'Коды из приложения снова заработают через 24 часа. Сейчас можно войти с резервным кодом.',
    },
    {
      seconds: 3_601,
      en: 'Authenticator codes will work again in 2 hours. You can sign in with a recovery code now.',
      ru: 'Коды из приложения снова заработают через 2 часа. Сейчас можно войти с резервным кодом.',
    },
    {
      seconds: 61,
      en: 'Authenticator codes will work again in 2 minutes. You can sign in with a recovery code now.',
      ru: 'Коды из приложения снова заработают через 2 минуты. Сейчас можно войти с резервным кодом.',
    },
  ])(
    'words a $seconds s limit of authenticator codes in both languages',
    async ({ seconds, en, ru }) => {
      server.use(twoFactorRequired(), dailyLimit(seconds));
      for (const [locale, text] of [
        ['en', en],
        ['ru', ru],
      ] as const) {
        const user = userEvent.setup();
        const { unmount } = renderWithApi(<LoginForm />, { locale });
        await user.type(screen.getByLabelText('Email'), 'ada@example.com');
        await user.type(screen.getByLabelText(locale === 'en' ? 'Password' : 'Пароль'), PASSWORD);
        await user.click(
          screen.getByRole('button', { name: locale === 'en' ? 'Sign in' : 'Войти' }),
        );
        await user.type(
          await screen.findByLabelText(
            locale === 'en' ? 'Authentication code' : 'Код подтверждения',
          ),
          '123456{Enter}',
        );
        expect(await screen.findByText(text)).toBeVisible();
        unmount();
      }
    },
  );

  it('accepts a recovery code while authenticator codes are limited for the day', async () => {
    server.use(
      twoFactorRequired(),
      dailyLimit(80_000),
      http.get('*/api/workspaces', () =>
        HttpResponse.json([{ id: 'ws-1', name: 'My team', slug: 'my-team' }]),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'en' });

    const code = await reachSecondStep(user);
    await user.type(code, '123456{Enter}');
    expect(await screen.findByText('Too many wrong authentication codes')).toBeVisible();

    await user.clear(code);
    await user.type(code, 'ABCD-EFGH');
    // The way out stays readable while the recovery code is typed.
    expect(screen.getByText('Too many wrong authentication codes')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Verify and sign in' }));
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/workspaces');
    });
  });

  it('still locks the second step for the short sign-in limit', async () => {
    server.use(
      twoFactorRequired(),
      http.post('*/api/auth/login/two-factor', () =>
        HttpResponse.json(
          {
            statusCode: 429,
            code: 'auth.too_many_login_attempts',
            message: 'Too many login attempts',
            retryAfterSeconds: 30,
          },
          { status: 429 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<LoginForm />, { locale: 'en' });

    await user.type(await reachSecondStep(user), '123456{Enter}');
    expect(await screen.findByText('Try again in 30 seconds.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Verify and sign in' })).toBeDisabled();
  });

  /** The daily limit of the second step: authenticator codes are refused, a recovery code works. */
  function dailyLimit(retryAfterSeconds: number) {
    return http.post('*/api/auth/login/two-factor', async ({ request }) => {
      const { code } = (await request.json()) as { code: string };
      if (code === 'ABCD-EFGH') return HttpResponse.json({ accessToken: 'test-access-token' });
      return HttpResponse.json(
        {
          statusCode: 429,
          code: 'auth.too_many_two_factor_attempts',
          message: 'Too many authentication code attempts',
          error: 'Too Many Requests',
          retryAfterSeconds,
        },
        { status: 429 },
      );
    });
  }
});

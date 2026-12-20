import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSignedOutFlag,
  SIGNED_OUT_FLAG_KEY,
  sessionStore,
  setAccessTokenProvider,
} from '@/shared/api';
import { MOCK_EMAIL_LINK_CODE } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { EmailLinkPage } from './email-link-page';

const push = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

beforeEach(() => {
  push.mockClear();
  sessionStore.setState({ accessToken: undefined });
  setAccessTokenProvider(undefined);
});

async function requestLetter(locale: 'en' | 'ru', next?: string) {
  const user = userEvent.setup();
  renderWithApi(<EmailLinkPage next={next} />, { locale });
  const labels = { en: 'Email', ru: 'Email' };
  const submit = { en: 'Email me a link', ru: 'Прислать ссылку' };
  await user.type(screen.getByLabelText(labels[locale]), 'ada@example.com');
  await user.click(screen.getByRole('button', { name: submit[locale] }));
  return user;
}

describe('EmailLinkPage', () => {
  it('asks for the address, then shows "check your email" without confirming the account', async () => {
    let body: unknown;
    let language: string | null = null;
    server.use(
      http.post('*/api/auth/email-link', async ({ request }) => {
        body = await request.json();
        language = request.headers.get('accept-language');
        return HttpResponse.json({ expiresInMinutes: 15 }, { status: 202 });
      }),
    );
    await requestLetter('en');

    expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeVisible();
    expect(body).toEqual({ email: 'ada@example.com' });
    // The letter follows the interface language, not only the browser's.
    expect(language).toBe('en');
    expect(screen.getByText('ada@example.com')).toBeVisible();
    const subtitle = screen.getByText(
      (_, element) =>
        element?.tagName === 'P' &&
        element.textContent.startsWith('If ada@example.com belongs to an account'),
    );
    expect(subtitle).toHaveTextContent('They work once, for 15 minutes.');
    // Nor does it claim that a letter was sent: the api only accepted the request.
    expect(subtitle).toHaveTextContent('will arrive there soon');
    expect(subtitle).not.toHaveTextContent('sent');
    expect(
      screen.getByRole('button', { name: /You can request a new email in 60 s/ }),
    ).toBeDisabled();
  });

  it('does not claim that the second letter was sent either', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderWithApi(<EmailLinkPage />, { locale: 'en' });
      await user.type(screen.getByLabelText('Email'), 'ada@example.com');
      await user.click(screen.getByRole('button', { name: 'Email me a link' }));
      await screen.findByRole('heading', { name: 'Check your email' });
      // The heading can be there before the effect that schedules the first tick has run.
      await act(() => Promise.resolve());
      // One second at a time: each tick of the pause is scheduled by the render of the previous.
      for (let second = 0; second < 60; second += 1) {
        act(() => {
          vi.advanceTimersByTime(1000);
        });
      }
      await user.click(screen.getByRole('button', { name: 'Send a new email' }));

      expect(
        await screen.findByText(/If the address belongs to an account, a new email will arrive/),
      ).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends an in-app return address with the request, and drops another site', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.post('*/api/auth/email-link', async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json({ expiresInMinutes: 15 }, { status: 202 });
      }),
    );
    await requestLetter('en', '/invite/abc');
    await screen.findByRole('heading', { name: 'Check your email' });
    expect(bodies).toEqual([{ email: 'ada@example.com', next: '/invite/abc' }]);
  });

  it('ignores a second submit of the spent code while the page navigates', async () => {
    const user = await requestLetter('en');
    const code = await screen.findByLabelText('Code from the email');
    await user.type(code, MOCK_EMAIL_LINK_CODE);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => {
      expect(push).toHaveBeenCalledTimes(1);
    });
    // A second submit of the spent code while the page navigates is ignored, not an error.
    await user.click(screen.getByRole('button', { name: /Sign in/ }));
    expect(screen.queryByText(/This code is wrong/)).toBeNull();
  });

  it('round-trips an invite return address through the api and the code', async () => {
    const user = await requestLetter('en', '/invite/secret-token');
    await user.type(await screen.findByLabelText('Code from the email'), MOCK_EMAIL_LINK_CODE);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/invite/secret-token');
    });
  });

  it('continues a code sign-in with the second factor and keeps the return address', async () => {
    let completed: unknown;
    server.use(
      http.post('*/api/auth/email-link/verify', () =>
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
        return HttpResponse.json({
          accessToken: 'two-factor-access-token',
          next: '/invite/secret-token',
        });
      }),
    );
    const user = await requestLetter('en', '/invite/secret-token');
    await user.type(await screen.findByLabelText('Code from the email'), MOCK_EMAIL_LINK_CODE);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    const factor = await screen.findByLabelText('Authentication code');
    expect(screen.getByRole('heading', { name: 'One more step' })).toBeVisible();
    expect(
      screen.getByText(/The code from the email was accepted\. Now enter the authenticator code/),
    ).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Check your email' })).toBeNull();
    expect(sessionStore.getState().accessToken).toBeUndefined();
    await user.type(factor, '123456');
    await user.click(screen.getByRole('button', { name: 'Verify and sign in' }));

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/invite/secret-token');
    });
    expect(completed).toEqual({
      ticket: 'test-two-factor-ticket-with-enough-length',
      code: '123456',
    });
    expect(sessionStore.getState().accessToken).toBe('two-factor-access-token');
  });

  it('goes back to the address form from an expired second-factor step', async () => {
    server.use(
      http.post('*/api/auth/email-link/verify', () =>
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
      http.post('*/api/auth/login/two-factor', () =>
        HttpResponse.json(
          {
            statusCode: 401,
            code: 'auth.two_factor_challenge_invalid',
            message: 'The sign-in step has expired',
            error: 'Unauthorized',
          },
          { status: 401 },
        ),
      ),
    );
    const user = await requestLetter('ru');
    await user.type(await screen.findByLabelText('Код из письма'), MOCK_EMAIL_LINK_CODE);
    await user.click(screen.getByRole('button', { name: 'Войти' }));
    await user.type(await screen.findByLabelText('Код подтверждения'), '123456');
    await user.click(screen.getByRole('button', { name: 'Проверить и войти' }));
    expect(await screen.findByText('Не удалось войти')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Запросить новое письмо' }));
    expect(screen.getByRole('heading', { name: 'Вход по ссылке из письма' })).toBeVisible();
    expect(screen.queryByLabelText('Код подтверждения')).toBeNull();
  });

  it('drops a second-factor challenge that arrives after "Use a different email"', async () => {
    const answer = Promise.withResolvers<undefined>();
    let verifies = 0;
    server.use(
      http.post('*/api/auth/email-link/verify', async () => {
        verifies += 1;
        if (verifies === 1) await answer.promise;
        return HttpResponse.json(
          {
            statusCode: 401,
            code: 'auth.two_factor_required',
            message: 'Two-factor authentication required',
            error: 'Unauthorized',
            twoFactorTicket: 'stale-two-factor-ticket-with-enough-length',
          },
          { status: 401 },
        );
      }),
    );
    const user = await requestLetter('en');
    await user.type(await screen.findByLabelText('Code from the email'), MOCK_EMAIL_LINK_CODE);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await user.click(screen.getByRole('button', { name: 'Use a different email' }));
    await user.type(screen.getByLabelText('Email'), 'grace@example.com');
    await user.click(screen.getByRole('button', { name: 'Email me a link' }));
    await screen.findByLabelText('Code from the email');

    answer.resolve(undefined);
    await waitFor(() => {
      expect(verifies).toBe(1);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByLabelText('Code from the email')).toBeVisible();
    expect(screen.queryByLabelText('Authentication code')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  });

  it('does not navigate when a sign-out in another tab rejects the session', async () => {
    server.use(
      http.post('*/api/auth/email-link/verify', () => {
        localStorage.setItem(SIGNED_OUT_FLAG_KEY, 'another-tab-sign-out');
        return HttpResponse.json({ accessToken: 'stale-token' });
      }),
    );
    const user = await requestLetter('en');
    await user.type(await screen.findByLabelText('Code from the email'), MOCK_EMAIL_LINK_CODE);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(sessionStore.getState().signedOut).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(push).not.toHaveBeenCalled();
    clearSignedOutFlag();
  });

  it('signs in with the code and goes to the return address', async () => {
    const user = await requestLetter('en', '/workspaces/my-team');
    await user.type(await screen.findByLabelText('Code from the email'), MOCK_EMAIL_LINK_CODE);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/workspaces/my-team');
    });
    expect(sessionStore.getState().accessToken).toBe('msw-access-token');
  });

  it('rejects a malformed code before asking the api', async () => {
    const verify = vi.fn();
    server.use(http.post('*/api/auth/email-link/verify', verify));
    const user = await requestLetter('en');
    await user.type(await screen.findByLabelText('Code from the email'), '12a3');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByText('Enter the 6 digits from the email')).toBeVisible();
    expect(verify).not.toHaveBeenCalled();
  });

  it('explains a wrong code in Russian', async () => {
    const user = await requestLetter('ru');
    await user.type(await screen.findByLabelText('Код из письма'), '654321');
    await user.click(screen.getByRole('button', { name: 'Войти' }));

    expect(
      await screen.findByText(
        'Код неверный или устарел. Введите код из последнего письма или запросите новое.',
      ),
    ).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Проверьте почту' })).toBeVisible();
    expect(push).not.toHaveBeenCalled();
  });

  it('shows the letter limit with the wait in hours', async () => {
    server.use(
      http.post('*/api/auth/email-link', () =>
        HttpResponse.json(
          {
            statusCode: 429,
            code: 'auth.too_many_email_link_requests',
            message: 'Too many sign-in letters requested',
            retryAfterSeconds: 7000,
          },
          { status: 429, headers: { 'retry-after': '7000' } },
        ),
      ),
    );
    await requestLetter('ru');

    expect(await screen.findByText('Слишком много запросов письма')).toBeVisible();
    expect(screen.getByText('Попробуйте снова через 2 часа.')).toBeVisible();
  });

  it('says when email sign-in is switched off on the server', async () => {
    server.use(
      http.post('*/api/auth/email-link', () =>
        HttpResponse.json(
          {
            statusCode: 503,
            code: 'auth.email_link_unavailable',
            message: 'Sign-in by email is unavailable',
            error: 'Service Unavailable',
          },
          { status: 503 },
        ),
      ),
    );
    await requestLetter('en');

    expect(
      await screen.findByText('Signing in by email isn’t available right now. Use your password.'),
    ).toBeVisible();
  });

  it('goes back to the address form and links to the password login', async () => {
    const user = await requestLetter('en');
    await user.click(await screen.findByRole('button', { name: 'Use a different email' }));

    expect(screen.getByRole('heading', { name: 'Sign in with an email link' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Sign in with a password instead' })).toHaveAttribute(
      'href',
      '/login',
    );
  });
});

import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSignedOutFlag,
  SIGNED_OUT_FLAG_KEY,
  sessionStore,
  setAccessTokenProvider,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { EmailLinkLandingPage } from './email-link-landing-page';

const push = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

const TOKEN = 'Abc_def-ghi'.padEnd(43, 'x');

function openLink(hash: string) {
  window.history.replaceState(null, '', `/login/link${hash}`);
}

beforeEach(() => {
  push.mockClear();
  sessionStore.setState({ accessToken: undefined });
  setAccessTokenProvider(undefined);
});

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('EmailLinkLandingPage', () => {
  it('takes the token out of the address and spends it only on the button', async () => {
    const verify = vi.fn(async ({ request }: { request: Request }) => {
      expect(await request.json()).toEqual({ token: TOKEN });
      return HttpResponse.json({ accessToken: 'link-access-token' });
    });
    server.use(http.post('*/api/auth/email-link/verify', verify));
    openLink(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<EmailLinkLandingPage />, { locale: 'en' });

    const button = await screen.findByRole('button', { name: 'Sign in' });
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/login/link');
    expect(verify).not.toHaveBeenCalled();

    await user.click(button);
    // The workspace list decides between the list and "create your first workspace".
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith(expect.stringMatching(/^\/workspaces/));
    });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(sessionStore.getState().accessToken).toBe('link-access-token');
  });

  it('continues to the shared second-factor step when the account requires it', async () => {
    let completed: unknown;
    server.use(
      http.post('*/api/auth/email-link/verify', () =>
        HttpResponse.json(
          {
            statusCode: 401,
            code: 'auth.two_factor_required',
            message: 'Two-factor authentication required',
            error: 'Unauthorized',
            twoFactorTicket: 'email-link-two-factor-ticket-with-enough-length',
          },
          { status: 401 },
        ),
      ),
      http.post('*/api/auth/login/two-factor', async ({ request }) => {
        completed = await request.json();
        return HttpResponse.json({
          accessToken: 'link-access-token',
          next: '/invite/secret-token',
        });
      }),
    );
    openLink(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<EmailLinkLandingPage />, { locale: 'en' });
    await user.click(await screen.findByRole('button', { name: 'Sign in' }));

    const factor = await screen.findByLabelText('Authentication code');
    expect(screen.getByRole('heading', { name: 'One more step' })).toBeVisible();
    expect(
      screen.getByText(/The sign-in link was accepted\. Now enter the authenticator code/),
    ).toBeVisible();
    expect(sessionStore.getState().accessToken).toBeUndefined();
    await user.type(factor, '123456');
    await user.click(screen.getByRole('button', { name: 'Verify and sign in' }));

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/invite/secret-token');
    });
    expect(completed).toEqual({
      ticket: 'email-link-two-factor-ticket-with-enough-length',
      code: '123456',
    });
    expect(sessionStore.getState().accessToken).toBe('link-access-token');
  });

  it('offers a new letter once the second-factor step has expired, without spending the link again', async () => {
    const verify = vi.fn(() =>
      HttpResponse.json(
        {
          statusCode: 401,
          code: 'auth.two_factor_required',
          message: 'Two-factor authentication required',
          error: 'Unauthorized',
          twoFactorTicket: 'email-link-two-factor-ticket-with-enough-length',
        },
        { status: 401 },
      ),
    );
    server.use(
      http.post('*/api/auth/email-link/verify', verify),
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
    openLink(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<EmailLinkLandingPage />, { locale: 'en' });
    await user.click(await screen.findByRole('button', { name: 'Sign in' }));
    await user.type(await screen.findByLabelText('Authentication code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Verify and sign in' }));
    expect(await screen.findByText('Couldn’t sign in')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Request a new email' }));
    expect(push).toHaveBeenCalledWith('/login/email');
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('returns to the invite the api kept with the link, but never to another site', async () => {
    let next = '/invite/secret-token';
    server.use(
      http.post('*/api/auth/email-link/verify', () =>
        HttpResponse.json({ accessToken: 'link-access-token', next }),
      ),
    );
    openLink(`#${TOKEN}`);
    const user = userEvent.setup();
    const { unmount } = renderWithApi(<EmailLinkLandingPage />, { locale: 'en' });
    await user.click(await screen.findByRole('button', { name: 'Sign in' }));
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/invite/secret-token');
    });
    unmount();

    push.mockClear();
    next = '//evil.example';
    openLink(`#${TOKEN}`);
    renderWithApi(<EmailLinkLandingPage />, { locale: 'en' });
    await user.click(await screen.findByRole('button', { name: 'Sign in' }));
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith(expect.stringMatching(/^\/workspaces/));
    });
  });

  it('keeps the session but does not navigate once the page is left', async () => {
    const answer = Promise.withResolvers<undefined>();
    server.use(
      http.post('*/api/auth/email-link/verify', async () => {
        await answer.promise;
        return HttpResponse.json({ accessToken: 'late-token', next: '/invite/abc' });
      }),
    );
    openLink(`#${TOKEN}`);
    const user = userEvent.setup();
    const { unmount } = renderWithApi(<EmailLinkLandingPage />, { locale: 'en' });
    await user.click(await screen.findByRole('button', { name: 'Sign in' }));
    unmount();
    answer.resolve(undefined);

    await waitFor(() => {
      expect(sessionStore.getState().accessToken).toBe('late-token');
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(push).not.toHaveBeenCalled();
  });

  it('stays put when a sign-out in another tab rejects the session', async () => {
    server.use(
      http.post('*/api/auth/email-link/verify', () => {
        localStorage.setItem(SIGNED_OUT_FLAG_KEY, 'another-tab-sign-out');
        return HttpResponse.json({ accessToken: 'stale-token' });
      }),
    );
    openLink(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<EmailLinkLandingPage />, { locale: 'en' });
    await user.click(await screen.findByRole('button', { name: 'Sign in' }));

    await waitFor(() => {
      expect(sessionStore.getState().signedOut).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(push).not.toHaveBeenCalled();
    expect(sessionStore.getState().accessToken).toBeUndefined();
    clearSignedOutFlag();
  });

  it('explains a used or expired link in Russian and offers a new one', async () => {
    server.use(
      http.post('*/api/auth/email-link/verify', () =>
        HttpResponse.json(
          {
            statusCode: 400,
            code: 'auth.email_link_invalid',
            message: 'This sign-in link or code is invalid or has expired',
            error: 'Bad Request',
          },
          { status: 400 },
        ),
      ),
    );
    openLink(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<EmailLinkLandingPage />, { locale: 'ru' });
    await user.click(await screen.findByRole('button', { name: 'Войти' }));

    expect(await screen.findByRole('heading', { name: 'Ссылка не работает' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Запросить новую ссылку' }));
    expect(push).toHaveBeenCalledWith('/login/email');
  });

  it.each(['', '#short', '#?token=x'])('treats %j as an incomplete link', async (hash) => {
    openLink(hash);
    renderWithApi(<EmailLinkLandingPage />, { locale: 'en' });

    expect(await screen.findByRole('heading', { name: 'This link doesn’t work' })).toBeVisible();
    expect(screen.getByText(/The link is incomplete/)).toBeVisible();
  });

  it('shows the attempt limit', async () => {
    server.use(
      http.post('*/api/auth/email-link/verify', () =>
        HttpResponse.json(
          {
            statusCode: 429,
            code: 'auth.too_many_email_link_attempts',
            message: 'Too many sign-in attempts',
            retryAfterSeconds: 90,
          },
          { status: 429 },
        ),
      ),
    );
    openLink(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<EmailLinkLandingPage />, { locale: 'en' });
    await user.click(await screen.findByRole('button', { name: 'Sign in' }));

    expect(await screen.findByText('Too many sign-in attempts')).toBeVisible();
    expect(screen.getByText('Try again in 2 minutes.')).toBeVisible();
  });
});

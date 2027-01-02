import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSignedOutFlag, sessionStore, setAccessTokenProvider } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { goOffline, renderWithApi } from '@/shared/lib/testing';
import { GithubLandingPage } from './github-landing-page';

const push = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

const TICKET = 'Abc_def-ghi'.padEnd(43, 'x');

function openPage(hash: string) {
  window.history.replaceState(null, '', `/login/github${hash}`);
}

beforeEach(() => {
  push.mockClear();
  clearSignedOutFlag();
  sessionStore.setState({ accessToken: undefined });
  setAccessTokenProvider(undefined);
});

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('GithubLandingPage', () => {
  it('takes the ticket out of the address and spends it at once', async () => {
    const complete = vi.fn(async ({ request }: { request: Request }) => {
      expect(await request.json()).toEqual({ ticket: TICKET });
      return HttpResponse.json({ accessToken: 'github-access-token', next: '/invite/abc' });
    });
    server.use(http.post('*/api/auth/github/complete', complete));
    openPage(`#ticket=${TICKET}`);
    renderWithApi(<GithubLandingPage />, { locale: 'en' });

    // The fragment is gone before the request finishes, so a refresh cannot replay it.
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/login/github');

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/invite/abc');
    });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(sessionStore.getState().accessToken).toBe('github-access-token');
  });

  it('holds the ticket while there is no network and signs in when it is back (UL-843)', async () => {
    server.use(
      http.post('*/api/auth/github/complete', () => HttpResponse.json({ accessToken: 'tok' })),
    );
    const network = goOffline(server);
    openPage(`#ticket=${TICKET}`);
    renderWithApi(<GithubLandingPage next="/invite/abc" />, { locale: 'en' });
    // Long enough for a request that is not held back to fail.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole('button')).not.toBeInTheDocument();

    expect(await network.comeBack()).toEqual(['POST /api/auth/github/complete']);
    await waitFor(() => {
      expect(push).toHaveBeenCalled();
    });
    expect(sessionStore.getState().accessToken).toBe('tok');
  });

  it('spends the ticket once even in StrictMode', async () => {
    const complete = vi.fn(() => HttpResponse.json({ accessToken: 'tok' }));
    server.use(http.post('*/api/auth/github/complete', complete));
    openPage(`#ticket=${TICKET}`);
    renderWithApi(<GithubLandingPage />, { locale: 'en' });

    await waitFor(() => {
      expect(complete).toHaveBeenCalledTimes(1);
    });
  });

  it('asks an account with two-factor authentication for its code before the session', async () => {
    let completed: unknown;
    server.use(
      http.post('*/api/auth/github/complete', () =>
        HttpResponse.json(
          {
            statusCode: 401,
            code: 'auth.two_factor_required',
            message: 'Two-factor authentication required',
            error: 'Unauthorized',
            twoFactorTicket: 'github-two-factor-ticket-with-enough-length',
          },
          { status: 401 },
        ),
      ),
      http.post('*/api/auth/login/two-factor', async ({ request }) => {
        completed = await request.json();
        return HttpResponse.json({ accessToken: 'github-access-token', next: '/invite/abc' });
      }),
    );
    openPage(`#ticket=${TICKET}`);
    const user = userEvent.setup();
    renderWithApi(<GithubLandingPage next="/invite/abc" />, { locale: 'en' });

    const factor = await screen.findByLabelText('Authentication code');
    expect(screen.getByRole('heading', { name: 'One more step' })).toBeVisible();
    expect(
      screen.getByText(/GitHub confirmed your account\. Now enter the authenticator code/),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Back to sign-in options' })).toBeVisible();
    expect(sessionStore.getState().accessToken).toBeUndefined();
    expect(push).not.toHaveBeenCalled();
    await user.type(factor, '123456');
    await user.click(screen.getByRole('button', { name: 'Verify and sign in' }));

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/invite/abc');
    });
    expect(completed).toEqual({
      ticket: 'github-two-factor-ticket-with-enough-length',
      code: '123456',
    });
    expect(sessionStore.getState().accessToken).toBe('github-access-token');
  });

  it.each([
    ['auth.github_state_invalid', 'interrupted or has expired'],
    ['auth.github_no_verified_email', 'primary email isn’t verified'],
    ['auth.github_no_deliverable_email', 'can receive mail'],
    ['auth.github_unlinked', 'unlinked'],
    ['auth.github_email_unverified', 'isn’t confirmed'],
    ['auth.github_email_ambiguous', 'more than one account'],
    ['auth.github_unavailable', 'isn’t available'],
    ['auth.github_upstream', 'didn’t answer'],
    ['auth.unauthorized', 'deactivated'],
    ['auth.account_blocked', 'deactivated'],
    ['auth.registration_closed', 'Registration is closed'],
    ['auth.registration_invite_required', 'by invitation only'],
    ['auth.email_domain_not_allowed', 'this email domain'],
  ])('explains the fragment error %s', async (code, excerpt) => {
    openPage(`#error=${code}`);
    renderWithApi(<GithubLandingPage />, { locale: 'en' });

    expect(await screen.findByText('Couldn’t sign in with GitHub')).toBeInTheDocument();
    expect(screen.getByText((content) => content.includes(excerpt))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to sign in' })).toBeInTheDocument();
  });

  it('explains a spent or unknown ticket', async () => {
    server.use(
      http.post('*/api/auth/github/complete', () =>
        HttpResponse.json(
          { statusCode: 400, code: 'auth.github_ticket_invalid', message: 'invalid' },
          { status: 400 },
        ),
      ),
    );
    openPage(`#ticket=${TICKET}`);
    renderWithApi(<GithubLandingPage />, { locale: 'en' });

    expect(await screen.findByText('Couldn’t sign in with GitHub')).toBeInTheDocument();
    expect(
      screen.getByText('The sign-in expired before it finished. Start it again.'),
    ).toBeInTheDocument();
  });

  it('explains when the account was deactivated before completion', async () => {
    server.use(
      http.post('*/api/auth/github/complete', () =>
        HttpResponse.json(
          { statusCode: 401, code: 'auth.unauthorized', message: 'account deactivated' },
          { status: 401 },
        ),
      ),
    );
    openPage(`#ticket=${TICKET}`);
    renderWithApi(<GithubLandingPage />, { locale: 'en' });

    expect(await screen.findByText('Couldn’t sign in with GitHub')).toBeInTheDocument();
    expect(screen.getByText('This account is deactivated.')).toBeInTheDocument();
  });

  it('keeps the invitation on the way back from an unavailable GitHub sign-in', async () => {
    const user = userEvent.setup();
    openPage('#error=auth.github_unavailable');
    renderWithApi(<GithubLandingPage next="/invite/abc" />, { locale: 'en' });

    await user.click(await screen.findByRole('button', { name: 'Back to sign in' }));

    expect(push).toHaveBeenCalledWith('/login?next=%2Finvite%2Fabc');
  });

  it('shows the missing screen when there is no fragment', async () => {
    openPage('');
    renderWithApi(<GithubLandingPage />, { locale: 'en' });

    expect(await screen.findByText('This link doesn’t work')).toBeInTheDocument();
  });
});

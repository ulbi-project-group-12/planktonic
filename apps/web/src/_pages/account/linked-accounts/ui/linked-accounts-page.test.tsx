import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { sessionStore, setAccessTokenProvider } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { LinkedAccountsPage } from './linked-accounts-page';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

// Radix uses ResizeObserver, which jsdom lacks.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const LINKED = {
  provider: 'github',
  login: 'octocat',
  email: 'octocat@example.com',
  linkedAt: '2026-12-01T10:00:00.000Z',
};

function listAccounts(body: unknown[] = []) {
  server.use(http.get('*/api/auth/linked-accounts', () => HttpResponse.json(body)));
}

function openPage(hash: string) {
  window.history.replaceState(null, '', `/settings/linked-accounts${hash}`);
}

beforeEach(() => {
  sessionStore.setState({ accessToken: 'the-access-token' });
  setAccessTokenProvider(undefined);
  openPage('');
});

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('LinkedAccountsPage', () => {
  it('offers linking when nothing is linked, and navigates to the authorize address', async () => {
    listAccounts([]);
    const start = vi.fn(() =>
      HttpResponse.json({ authorizeUrl: 'https://github.com/login/oauth/authorize?state=x' }),
    );
    server.use(http.post('*/api/auth/github/link', start));
    const user = userEvent.setup();
    renderWithApi(<LinkedAccountsPage />, { locale: 'en' });

    const button = await screen.findByRole('button', { name: 'Link account' });
    // The click ends in window.location.assign, which jsdom only logs as not implemented.
    await user.click(button);

    await waitFor(() => {
      expect(start).toHaveBeenCalledTimes(1);
    });
  });

  it('shows the linked account and unlinks it after the confirmation', async () => {
    listAccounts([LINKED]);
    const unlinkMock = vi.fn(() => new HttpResponse(null, { status: 200 }));
    server.use(http.delete('*/api/auth/linked-accounts/github', unlinkMock));
    const user = userEvent.setup();
    renderWithApi(<LinkedAccountsPage />, { locale: 'en' });

    expect(await screen.findByText('@octocat · linked Dec 1, 2026')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Unlink GitHub account @octocat' }));

    // The confirmation explains the email-link fallback before the destructive button.
    expect(await screen.findByText('Unlink the GitHub account?')).toBeInTheDocument();
    expect(screen.getByText(/sign in with a link sent to your address/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Unlink' }));

    await waitFor(() => {
      expect(unlinkMock).toHaveBeenCalledTimes(1);
    });
  });

  it('explains why GitHub cannot be unlinked when it is the last way to sign in', async () => {
    listAccounts([LINKED]);
    server.use(
      http.delete('*/api/auth/linked-accounts/github', () =>
        HttpResponse.json(
          {
            statusCode: 409,
            code: 'auth.github_unlink_locked_out',
            message: 'GitHub is the only way to sign in to this account',
          },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<LinkedAccountsPage />, { locale: 'en' });

    await user.click(await screen.findByRole('button', { name: 'Unlink GitHub account @octocat' }));
    await user.click(await screen.findByRole('button', { name: 'Unlink' }));

    expect(await screen.findByText('The action failed')).toBeInTheDocument();
    expect(screen.getByText(/Set a password first/)).toBeInTheDocument();
  });

  it('confirms a fragment ticket with the account name, then spends it', async () => {
    listAccounts([]);
    const complete = vi.fn(async ({ request }: { request: Request }) => {
      expect(await request.json()).toEqual({ ticket: 'A'.repeat(43) });
      return HttpResponse.json(LINKED);
    });
    server.use(http.post('*/api/auth/github/link/complete', complete));
    openPage(`#ticket=${'A'.repeat(43)}&login=octocat`);
    const user = userEvent.setup();
    renderWithApi(<LinkedAccountsPage />, { locale: 'en' });

    // The fragment is gone at once, and the dialog names the account being linked.
    expect(window.location.hash).toBe('');
    expect(await screen.findByText('Link GitHub account @octocat?')).toBeInTheDocument();
    expect(complete).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Link account' }));
    await waitFor(() => {
      expect(complete).toHaveBeenCalledTimes(1);
    });
  });

  it('does not spend the ticket when the dialog is cancelled', async () => {
    listAccounts([]);
    const complete = vi.fn(() => HttpResponse.json(LINKED));
    server.use(http.post('*/api/auth/github/link/complete', complete));
    openPage(`#ticket=${'A'.repeat(43)}&login=octocat`);
    const user = userEvent.setup();
    renderWithApi(<LinkedAccountsPage />, { locale: 'en' });

    expect(await screen.findByText('Link GitHub account @octocat?')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(complete).not.toHaveBeenCalled();
  });

  it.each([
    ['auth.github_account_taken', 'already linked to another user'],
    ['auth.github_no_deliverable_email', 'can receive mail'],
    ['auth.github_cancelled', 'cancelled'],
    ['auth.github_email_unverified', 'isn’t confirmed'],
    ['auth.github_unlinked', 'unlinked'],
  ])('explains the fragment error %s', async (code, excerpt) => {
    listAccounts([]);
    openPage(`#error=${code}`);
    renderWithApi(<LinkedAccountsPage />, { locale: 'en' });

    expect(await screen.findByText('Couldn’t link the account')).toBeInTheDocument();
    expect(screen.getByText((content) => content.includes(excerpt))).toBeInTheDocument();
  });
});

describe('an answer after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('does not leave for GitHub %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    listAccounts([]);
    const assign = vi.fn();
    const { origin, pathname, href, protocol } = window.location;
    vi.stubGlobal('location', { origin, pathname, href, protocol, search: '', hash: '', assign });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const held = holdAnswer(() =>
      HttpResponse.json({ authorizeUrl: 'https://github.com/login/oauth/authorize?state=x' }),
    );
    server.use(http.post('*/api/auth/github/link', held.handler));
    const { queryClient } = renderWithApi(<LinkedAccountsPage />, { locale: 'en' });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Link account' }));
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(assign).not.toHaveBeenCalled();
  });
});

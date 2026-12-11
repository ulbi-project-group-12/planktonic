import { screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureSessionHandlers,
  sessionStore,
  setAccessTokenProvider,
  setRefreshHandler,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { LEGACY_INVITE_LINKS_UNTIL, readPendingInvite } from '@/shared/config';
import { renderWithApi } from '@/shared/lib/testing';
import { InviteLayout } from './invite-layout';

const TOKEN = 'invite-token-0123456789abcdefghij';
const replace = vi.fn();
let pathname = '/invite';

vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useRouter: () => ({ replace }),
}));

function renderLayout() {
  return renderWithApi(
    <InviteLayout>
      <main>invite screen</main>
    </InviteLayout>,
  );
}

function openAddress(address: string) {
  window.history.replaceState(null, '', address);
  pathname = new URL(address, window.location.origin).pathname;
}

function rejectRefresh() {
  server.use(
    http.post('/api/auth/refresh', () =>
      HttpResponse.json({ statusCode: 401, message: 'Unauthorized' }, { status: 401 }),
    ),
  );
}

describe('InviteLayout', () => {
  beforeEach(() => {
    replace.mockClear();
    localStorage.clear();
    ensureSessionHandlers();
    sessionStore.setState({ accessToken: undefined, signedOut: false, restoreStatus: 'idle' });
    openAddress(`/invite#${TOKEN}`);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sessionStore.setState({ accessToken: undefined, signedOut: false, restoreStatus: 'idle' });
    setAccessTokenProvider(undefined);
    setRefreshHandler(undefined);
  });

  it('sends a guest to the login screen with a `next` that holds no token (UL-477)', async () => {
    rejectRefresh();
    renderLayout();

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith('/login?next=%2Finvite');
    });
    // First the router learns the bare address (its own copy still had the fragment).
    expect(replace.mock.calls).toEqual([['/invite', { scroll: false }], ['/login?next=%2Finvite']]);
    expect(screen.queryByText('invite screen')).not.toBeInTheDocument();
    // The token left the address bar and waits in storage for the return.
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/invite');
    expect(readPendingInvite()).toBe(TOKEN);
  });

  it('restores the session of a fresh tab and shows the invite', async () => {
    renderLayout();

    expect(await screen.findByText('invite screen')).toBeInTheDocument();
    expect(sessionStore.getState().accessToken).toBe('msw-refreshed-token');
    expect(replace).toHaveBeenCalledExactlyOnceWith('/invite', { scroll: false });
    expect(readPendingInvite()).toBe(TOKEN);
  });

  it('captures a second link pasted into the same tab (a fragment change, no reload)', async () => {
    openAddress('/invite');
    renderLayout();
    expect(await screen.findByText('invite screen')).toBeInTheDocument();

    const second = 'second-invite-token-0123456789abcdef';
    window.history.replaceState(null, '', `/invite#${second}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));

    await waitFor(() => {
      expect(readPendingInvite()).toBe(second);
    });
    expect(window.location.hash).toBe('');
    expect(replace).toHaveBeenCalledWith('/invite', { scroll: false });
  });

  it('keeps an old-format link working: stores its token and moves to /invite', async () => {
    // Before the sunset, whatever today's date is; the sunset itself has its own test.
    vi.spyOn(Date, 'now').mockReturnValue(LEGACY_INVITE_LINKS_UNTIL - 60 * 60 * 1_000);
    rejectRefresh();
    openAddress(`/invite/${TOKEN}`);
    renderLayout();

    await waitFor(() => {
      expect(replace).toHaveBeenCalledExactlyOnceWith('/invite');
    });
    expect(readPendingInvite(LEGACY_INVITE_LINKS_UNTIL - 60 * 60 * 1_000)).toBe(TOKEN);
    // The gate never ran on the old address, so no login `next` carried the token.
    expect(replace).not.toHaveBeenCalledWith(expect.stringContaining('/login'));
    expect(screen.queryByText('invite screen')).not.toBeInTheDocument();
  });

  it('leaves the channel invitation page, which shares this layout, to the gate', async () => {
    openAddress(
      '/channel-invite/team/0193a5e0-0000-7000-8000-000000000001/0193a5e0-0000-7000-8000-000000000002',
    );
    renderLayout();

    expect(await screen.findByText('invite screen')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
    expect(readPendingInvite()).toBeUndefined();
  });

  it('stops accepting old-format links after their sunset date', () => {
    vi.spyOn(Date, 'now').mockReturnValue(LEGACY_INVITE_LINKS_UNTIL);
    openAddress(`/invite/${TOKEN}`);
    renderLayout();

    // The route's own 404 renders; nothing is kept and nobody is redirected.
    expect(screen.getByText('invite screen')).toBeInTheDocument();
    expect(readPendingInvite(LEGACY_INVITE_LINKS_UNTIL)).toBeUndefined();
    expect(replace).not.toHaveBeenCalled();
  });
});

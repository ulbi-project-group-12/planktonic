import type { ReactElement } from 'react';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSignedOutFlag,
  ensureSessionHandlers,
  getAuthMeQueryKey,
  sessionStore,
  setAccessTokenProvider,
  setRefreshHandler,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, type RenderWithApiOptions } from '@/shared/lib/testing';
import { AppLayout } from './app-layout';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithApiOptions = {}) =>
  renderWithApi(ui, { locale: 'ru', ...options });

const push = vi.fn();
const replace = vi.fn();

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/workspaces',
  useRouter: () => ({ push, replace }),
  useParams: () => ({}),
}));

const profile = {
  id: '019a8f00-0000-7000-8000-000000000004',
  name: 'Ада Лавлейс',
  email: 'ada@example.com',
  // A confirmed account: the gate sends an unconfirmed one to /verify-email (UL-158).
  emailVerified: true,
};

function renderLayout() {
  return renderRu(
    <AppLayout>
      <main>content</main>
    </AppLayout>,
  );
}

describe('AppLayout behind the login', () => {
  beforeEach(() => {
    push.mockClear();
    replace.mockClear();
    ensureSessionHandlers();
    sessionStore.setState({ accessToken: undefined, signedOut: false, restoreStatus: 'done' });
    window.history.replaceState(null, '', '/workspaces');
    server.use(http.get('/api/auth/me', () => HttpResponse.json(profile)));
  });

  afterEach(() => {
    cleanup();
    clearSignedOutFlag();
    sessionStore.setState({ accessToken: undefined, signedOut: false, restoreStatus: 'idle' });
    setAccessTokenProvider(undefined);
    setRefreshHandler(undefined);
  });

  it('does not mount the shell for a guest and sends them to login', async () => {
    server.use(
      http.post('/api/auth/refresh', () =>
        HttpResponse.json({ statusCode: 401, message: 'Unauthorized' }, { status: 401 }),
      ),
    );

    renderLayout();

    await waitFor(() => {
      expect(replace).toHaveBeenCalledExactlyOnceWith('/login?next=%2Fworkspaces');
    });
    expect(screen.queryByRole('banner')).not.toBeInTheDocument();
    expect(screen.queryByText('content')).not.toBeInTheDocument();
  });

  it('shows the signed-in user in the header and signs out from its menu', async () => {
    const logout = vi.fn<(request: Request) => void>();
    const refresh = vi.fn();
    server.use(
      http.post('/api/auth/logout', ({ request }) => {
        logout(request);
        return HttpResponse.json({});
      }),
      http.post('/api/auth/refresh', () => {
        refresh();
        return HttpResponse.json({ accessToken: 'unexpected-refresh' });
      }),
    );
    setAccessTokenProvider(() => sessionStore.getState().accessToken);
    sessionStore.setState({ accessToken: 'test-access-token' });
    const user = userEvent.setup();
    const { queryClient } = renderLayout();

    expect(await screen.findByText('content')).toBeInTheDocument();
    expect(queryClient.getQueryData(getAuthMeQueryKey())).toEqual(profile);
    await user.click(screen.getByRole('button', { name: `Меню пользователя ${profile.name}` }));
    await user.click(screen.getByRole('menuitem', { name: /Выйти/ }));

    await waitFor(() => {
      expect(replace).toHaveBeenCalledExactlyOnceWith('/login');
    });
    expect(sessionStore.getState().accessToken).toBeUndefined();
    expect(queryClient.getQueryData(getAuthMeQueryKey())).toBeUndefined();
    expect(logout).toHaveBeenCalledOnce();
    const request = logout.mock.calls[0]![0];
    expect(request.credentials).toBe('same-origin');
    expect(request.headers.has('authorization')).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.queryByRole('banner')).not.toBeInTheDocument();
  });
});

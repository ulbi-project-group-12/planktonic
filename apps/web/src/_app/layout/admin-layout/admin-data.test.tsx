import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { AdminUsersPage } from '@/_pages/admin/users';
import { getAdminModeQueryKey } from '@/shared/api';
import { createAdminHandlers } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { AdminAccess } from './admin-access';

vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/users',
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000);
const openMode = () => {
  server.use(...createAdminHandlers({ role: 'platform_admin', modeUntil: inAnHour() }));
};
const renderUsers = () =>
  renderWithApi(
    <AdminAccess>
      <AdminUsersPage />
    </AdminAccess>,
  );
const refresh = () => userEvent.click(screen.getByRole('button', { name: 'Refresh' }));

describe('the admin screens behind the gate', () => {
  it('leaves no admin data in the cache once the mode has expired', async () => {
    openMode();
    const { queryClient } = renderUsers();
    await screen.findByRole('link', { name: 'Anna Petrova' });
    // What other screens would have left: a card's key does not start with its list's.
    queryClient.setQueryData(['/api/admin/users/someone'], {});
    queryClient.setQueryData(['/api/admin/workspaces', { sort: 'name' }], {});
    queryClient.setQueryData(['/api/admin/workspaces/some'], {});
    queryClient.setQueryData(['/api/admin/stats'], {});

    server.use(
      ...createAdminHandlers({
        role: 'platform_admin',
        modeUntil: new Date(Date.now() - 60_000),
      }),
    );
    await refresh();

    expect(await screen.findByRole('heading', { name: 'Platform administration' })).toBeVisible();
    await waitFor(() => {
      expect(
        queryClient
          .getQueryCache()
          .getAll()
          .map((query) => String(query.queryKey[0]))
          .filter((key) => key.startsWith('/api/admin/')),
      ).toEqual([getAdminModeQueryKey()[0]]);
    });
  });

  it('shows the not-found page when a list answers 404', async () => {
    openMode();
    const { queryClient } = renderUsers();
    await screen.findByRole('link', { name: 'Anna Petrova' });
    queryClient.setQueryData(['/api/admin/workspaces/some'], {});

    // The role was taken away: every platform route now answers 404.
    server.use(...createAdminHandlers());
    await refresh();

    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
    expect(screen.queryByText('Anna Petrova')).not.toBeInTheDocument();
    // Nor is anything left for whoever opens the area next on this browser.
    await waitFor(() => {
      expect(
        queryClient
          .getQueryCache()
          .getAll()
          .map((query) => String(query.queryKey[0]))
          .filter((key) => key.startsWith('/api/admin/')),
      ).toEqual([getAdminModeQueryKey()[0]]);
    });
  });

  it('shows the api text when the probe says 2FA is required', async () => {
    server.use(
      http.get('*/api/admin/mode', () =>
        HttpResponse.json(
          { statusCode: 403, code: 'platform.two_factor_required', message: 'x' },
          { status: 403 },
        ),
      ),
    );
    renderUsers();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Turn on two-factor authentication to open the platform admin.',
    );
  });
});

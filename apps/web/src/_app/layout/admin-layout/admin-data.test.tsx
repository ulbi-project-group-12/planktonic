import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { AdminUserPage, AdminUsersPage } from '@/_pages/admin/users';
import { AdminWorkspacesPage } from '@/_pages/admin/workspaces';
import { createQueryClient, getAdminModeQueryKey } from '@/shared/api';
import { createAdminHandlers, MOCK_ADMIN_CODE, mockAdminUser } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, renderWithApi } from '@/shared/lib/testing';
import { AdminAccess } from './admin-access';

vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/users',
  useParams: () => ({ userId: '019a8f00-0000-7000-8000-cc0000000002' }),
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

  /** What a visit left behind: an open mode that has run out since, and a list. */
  function leftBehind() {
    const queryClient = createQueryClient({ retry: false });
    const then = Date.now() - 60_000;
    queryClient.setQueryData(
      getAdminModeQueryKey(),
      { active: true, expiresAt: new Date(then).toISOString() },
      { updatedAt: then },
    );
    queryClient.setQueryData(
      ['/api/admin/users', { sort: 'newest' }],
      { items: [mockAdminUser(1, { name: 'Left Behind' })], total: 1 },
      { updatedAt: then },
    );
    return queryClient;
  }

  it('draws nothing of an earlier visit before the api says the mode is still open', async () => {
    openMode();
    const held = holdAnswer(() =>
      HttpResponse.json({ active: true, expiresAt: inAnHour().toISOString() }),
    );
    server.use(http.get('*/api/admin/mode', held.handler));
    renderWithApi(
      <AdminAccess>
        <AdminUsersPage />
      </AdminAccess>,
      { queryClient: leftBehind() },
    );
    await held.asked;

    expect(screen.queryByText('Left Behind')).not.toBeInTheDocument();
    held.answer();
    // The new deadline is a new period: the list is read, not taken from the earlier one.
    expect(await screen.findByRole('link', { name: 'Anna Petrova' })).toBeVisible();
    expect(screen.queryByText('Left Behind')).not.toBeInTheDocument();
  });

  it('keeps it hidden when the api cannot be asked', async () => {
    server.use(http.get('*/api/admin/mode', () => new HttpResponse(null, { status: 500 })));
    renderWithApi(
      <AdminAccess>
        <AdminUsersPage />
      </AdminAccess>,
      { queryClient: leftBehind() },
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check admin access');
    expect(screen.queryByText('Left Behind')).not.toBeInTheDocument();
  });

  const usersBehindGate = async () => {
    openMode();
    const view = renderUsers();
    await screen.findByRole('link', { name: 'Anna Petrova' });
    return view;
  };
  const roleGone = () =>
    HttpResponse.json({ code: 'resource.not_found', message: 'Not Found' }, { status: 404 });
  const down = () => new HttpResponse(null, { status: 500 });

  it('takes the data out on a refusal without waiting for the mode check', async () => {
    const { queryClient } = await usersBehindGate();
    queryClient.setQueryData(['/api/admin/workspaces/some'], { name: 'Kept before' });

    server.use(http.get('*/api/admin/mode', down), http.get('*/api/admin/users', roleGone));
    await refresh();

    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.queryByText('Anna Petrova')).not.toBeInTheDocument();
    expect(queryClient.getQueryData(['/api/admin/workspaces/some'])).toBeUndefined();
  });

  it('keeps what it shows when a refresh only fails', async () => {
    await usersBehindGate();

    server.use(http.get('*/api/admin/users', down));
    await refresh();

    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.getByText('Anna Petrova')).toBeVisible();
  });

  it('reads anew, and never shows the old list, when the mode has a new deadline', async () => {
    const { queryClient } = await usersBehindGate();
    const held = holdAnswer(() => HttpResponse.json({ items: [], total: 0 }));
    server.use(
      ...createAdminHandlers({
        role: 'platform_admin',
        modeUntil: new Date(Date.now() + 2 * 60 * 60 * 1000),
      }),
    );
    server.use(http.get('*/api/admin/users', held.handler));

    await act(() => queryClient.invalidateQueries({ queryKey: getAdminModeQueryKey() }));

    await held.asked;
    expect(screen.queryByText('Anna Petrova')).not.toBeInTheDocument();
    held.answer();
  });

  it('neither reads again nor forgets while the same mode goes on', async () => {
    let reads = 0;
    const { queryClient } = await usersBehindGate();
    server.events.on('request:start', ({ request }) => {
      if (new URL(request.url).pathname === '/api/admin/users') reads += 1;
    });
    const row = screen.getByRole('link', { name: 'Anna Petrova' });

    await act(() => queryClient.invalidateQueries({ queryKey: getAdminModeQueryKey() }));

    expect(row).toBeInTheDocument();
    expect(reads).toBe(0);
    server.events.removeAllListeners();
  });

  it('asks the api before it draws what an earlier visit left, though its time is not over', async () => {
    openMode();
    const queryClient = leftBehind();
    queryClient.setQueryData(
      getAdminModeQueryKey(),
      { active: true, expiresAt: inAnHour().toISOString() },
      { updatedAt: Date.now() - 60_000 },
    );
    const held = holdAnswer(() => HttpResponse.json({ active: false, expiresAt: null }));
    server.use(http.get('*/api/admin/mode', held.handler));
    renderWithApi(
      <AdminAccess>
        <AdminUsersPage />
      </AdminAccess>,
      { queryClient },
    );
    await held.asked;

    expect(screen.queryByText('Left Behind')).not.toBeInTheDocument();
    held.answer();
  });

  /** The api refuses, the mode probe cannot tell yet; then the next answer is slow to come. */
  async function refusedThenRetried(path: string, refuse: () => Promise<void>) {
    server.use(http.get('*/api/admin/mode', down), http.get(path, roleGone, { once: true }));
    await refuse();
    await screen.findAllByRole('alert');
    const held = holdAnswer(() => HttpResponse.json({ items: [], total: 0, nextCursor: null }));
    server.use(http.get(path, held.handler));
    await userEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]!);
    await held.asked;
  }

  it.each([
    ['the next page of users', () => userEvent.click(screen.getByRole('button', { name: 'Next' }))],
    ['a search of users', () => userEvent.type(screen.getByRole('searchbox'), 'xyz{Enter}')],
  ])('shows no earlier rows while %s is asked for again', async (_name, act_) => {
    server.use(
      ...createAdminHandlers({
        role: 'platform_admin',
        modeUntil: inAnHour(),
        users: Array.from({ length: 60 }, (_, i) => mockAdminUser(i + 1)),
      }),
    );
    renderUsers();
    await screen.findByRole('link', { name: 'Person 60' });

    await refusedThenRetried('*/api/admin/users', act_);

    expect(screen.queryByRole('link', { name: /^Person/ })).not.toBeInTheDocument();
  });

  it.each([
    ['a search of workspaces', () => userEvent.type(screen.getByRole('searchbox'), 'xyz{Enter}')],
    [
      'the list of workspaces in another order',
      async () => {
        await userEvent.click(screen.getByRole('button', { name: 'Sort by' }));
        await userEvent.click(screen.getByRole('option', { name: 'Name' }));
      },
    ],
  ])('shows no earlier rows while %s is asked for again', async (_name, act_) => {
    openMode();
    renderWithApi(
      <AdminAccess>
        <AdminWorkspacesPage />
      </AdminAccess>,
    );
    await screen.findByRole('link', { name: 'Acme' });

    await refusedThenRetried('*/api/admin/workspaces', act_);

    expect(screen.queryByRole('link', { name: 'Acme' })).not.toBeInTheDocument();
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

  it('asks for the code when the mode ended before a block, and keeps the typed reason', async () => {
    openMode();
    renderWithApi(
      <AdminAccess>
        <AdminUserPage />
      </AdminAccess>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Block' }));
    await userEvent.type(screen.getByRole('textbox', { name: /Reason/ }), 'Spam in channels');

    // The mode closed on the server: the action is refused and the code screen comes back.
    server.use(...createAdminHandlers({ role: 'platform_admin' }));
    await userEvent.click(screen.getByRole('button', { name: 'Block' }));
    const code = await screen.findByLabelText(/Authentication code/);
    expect(screen.queryByText('boris.with.a.rather', { exact: false })).not.toBeInTheDocument();

    await userEvent.type(code, MOCK_ADMIN_CODE);
    await userEvent.click(screen.getByRole('button', { name: 'Enter Admin Mode' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Block' }));

    expect(screen.getByRole('textbox', { name: /Reason/ })).toHaveValue('Spam in channels');
  });

  it('shows the not-found page when the role is gone at the press of Block', async () => {
    openMode();
    renderWithApi(
      <AdminAccess>
        <AdminUserPage />
      </AdminAccess>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Block' }));
    await userEvent.type(screen.getByRole('textbox', { name: /Reason/ }), 'Spam');

    server.use(...createAdminHandlers());
    await userEvent.click(screen.getByRole('button', { name: 'Block' }));

    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
    expect(screen.queryByText('Boris Unverified')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

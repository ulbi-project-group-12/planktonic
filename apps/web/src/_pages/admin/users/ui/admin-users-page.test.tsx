import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { onlineManager } from '@tanstack/react-query';
import { createQueryClient } from '@/shared/api';
import { createAdminHandlers, mockAdminUser, type MockAdminOptions } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
  type RenderWithApiOptions,
} from '@/shared/lib/testing';
import { AdminUsersPage } from './admin-users-page';

let search = '';
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(search),
}));

const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000);
const asAdmin = (options: MockAdminOptions = {}) => {
  server.use(...createAdminHandlers({ role: 'platform_admin', modeUntil: inAnHour(), ...options }));
};
const many = (count: number) => Array.from({ length: count }, (_, i) => mockAdminUser(i + 1));

/** The query strings of every list request, in order. */
let requests: string[] = [];
beforeEach(() => {
  search = '';
  requests = [];
  server.events.on('request:start', ({ request }) => {
    const url = new URL(request.url);
    if (url.pathname === '/api/admin/users') requests.push(url.search);
  });
});
afterEach(() => {
  server.events.removeAllListeners();
  vi.useRealTimers();
  onlineManager.setOnline(true);
});

const renderPage = (options: RenderWithApiOptions = {}) =>
  renderWithApi(<AdminUsersPage />, options);

const lists = (queryClient: ReturnType<typeof renderPage>['queryClient']) =>
  queryClient.getQueryCache().findAll({ queryKey: ['/api/admin/users'] }).length;

const searchField = () => screen.getByRole('searchbox', { name: 'Search by name or email' });
const type = (value: string) => {
  fireEvent.change(searchField(), { target: { value } });
};

const advance = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

/** Everything a browser does that could make a query read again. */
async function comeBack() {
  await act(async () => {
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
  });
}

async function choose(field: string, option: string) {
  await userEvent.click(screen.getByRole('button', { name: field }));
  await userEvent.click(screen.getByRole('option', { name: option }));
}

describe('AdminUsersPage', () => {
  it('shows the users with a link to each card', async () => {
    asAdmin();
    renderPage();

    const table = await screen.findByRole('table', { name: 'Users of the platform' });
    const link = await within(table).findByRole('link', { name: 'Anna Petrova' });
    expect(link).toHaveAttribute('href', '/admin/users/019a8f00-0000-7000-8000-cc0000000001');
    expect(within(table).getByText('Platform admin')).toBeVisible();
    expect(within(table).getByText('Deactivated')).toBeVisible();
    expect(within(table).getByText('Never')).toBeVisible();
    expect(requests).toEqual(['?sort=newest']);
  });

  it('does not read again on focus, reconnect or remount', async () => {
    asAdmin();
    const { queryClient, unmount } = renderPage();
    await screen.findByRole('link', { name: 'Anna Petrova' });

    await comeBack();
    unmount();
    renderPage({ queryClient });
    await screen.findByRole('link', { name: 'Anna Petrova' });
    await comeBack();

    expect(requests).toHaveLength(1);
    expect(queryClient.isFetching()).toBe(0);
  });

  it('does not read by itself after a failed refresh either', async () => {
    asAdmin();
    const { queryClient, unmount } = renderPage();
    await screen.findByRole('link', { name: 'Anna Petrova' });
    server.use(http.get('*/api/admin/users', () => new HttpResponse(null, { status: 500 })));

    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the data');
    // The rows already read stay.
    expect(screen.getByRole('link', { name: 'Anna Petrova' })).toBeVisible();
    await comeBack();
    unmount();
    renderPage({ queryClient });
    await comeBack();

    expect(queryClient.isFetching()).toBe(0);
    expect(requests).toHaveLength(2);
  });

  it('neither repeats nor restarts a read that is under way when Refresh is pressed again', async () => {
    asAdmin();
    renderPage();
    await screen.findByRole('link', { name: 'Anna Petrova' });
    const held = holdAnswer(() => HttpResponse.json({ items: [], total: 0 }));
    server.use(http.get('*/api/admin/users', held.handler));
    const refresh = screen.getByRole('button', { name: 'Refresh' });

    fireEvent.click(refresh);
    await held.asked;
    await userEvent.click(refresh);
    held.answer();

    expect(await screen.findByText('No users yet')).toBeVisible();
    expect(requests).toHaveLength(2);
  });

  it('does not repeat a failed read, with the retries the app has', async () => {
    asAdmin();
    server.use(http.get('*/api/admin/users', () => new HttpResponse(null, { status: 500 })));
    renderPage({ queryClient: createQueryClient() });

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the data');
    expect(requests).toHaveLength(1);
  });

  it('sends the search once the typing rests, and keeps it out of the address', async () => {
    asAdmin();
    const { queryClient } = renderPage();
    await screen.findByRole('link', { name: 'Anna Petrova' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    for (const value of ['a', 'an', 'ann', 'anna']) {
      type(value);
      advance(100);
    }
    advance(299);
    expect(lists(queryClient)).toBe(1);
    advance(1);
    expect(lists(queryClient)).toBe(2);
    vi.useRealTimers();

    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'Clara Gone' })).not.toBeInTheDocument();
    });
    expect(requests).toEqual(['?sort=newest', '?q=anna&sort=newest']);
    expect(window.location.href).not.toContain('anna');

    // Emptying the field shows the list read before, however old: nothing more is asked.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 120_000 });
    type('');
    expect(await screen.findByRole('link', { name: 'Clara Gone' })).toBeVisible();
    expect(queryClient.isFetching()).toBe(0);
    expect(requests).toHaveLength(2);
  });

  it('asks nothing for one character and says why', async () => {
    asAdmin();
    const { queryClient } = renderPage();
    await screen.findByRole('link', { name: 'Anna Petrova' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    type('a');
    advance(1000);
    fireEvent.submit(searchField());

    expect(lists(queryClient)).toBe(1);
    expect(searchField()).toHaveAccessibleDescription('Enter at least 2 characters.');
  });

  it('sends the search at once on Enter', async () => {
    asAdmin();
    const { queryClient } = renderPage();
    await screen.findByRole('link', { name: 'Anna Petrova' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    type('clara');
    fireEvent.submit(searchField());
    expect(lists(queryClient)).toBe(2);
    advance(1000);
    vi.useRealTimers();

    await waitFor(() => {
      expect(requests).toEqual(['?sort=newest', '?q=clara&sort=newest']);
    });
  });

  it('pages by offset and goes back to the first page when a filter or the order changes', async () => {
    asAdmin({ users: many(120) });
    renderPage();
    await screen.findByRole('link', { name: 'Person 120' });
    expect(screen.getByText(/50 of 120/)).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Page 2' }));
    await screen.findByRole('link', { name: 'Person 70' });
    expect(requests.at(-1)).toBe('?sort=newest&offset=50');

    await choose('Status', 'Active');
    await waitFor(() => {
      expect(requests.at(-1)).toBe('?status=active&sort=newest');
    });

    await userEvent.click(await screen.findByRole('button', { name: 'Page 3' }));
    await waitFor(() => {
      expect(requests.at(-1)).toBe('?status=active&sort=newest&offset=100');
    });
    await choose('Sort by', 'Name');
    await waitFor(() => {
      expect(requests.at(-1)).toBe('?status=active&sort=name');
    });
  });

  it('asks to narrow the search beyond the last page the api can serve', async () => {
    asAdmin();
    server.use(
      http.get('*/api/admin/users', () => HttpResponse.json({ items: [], total: 20_000 })),
    );
    renderPage();

    expect(await screen.findByText(/Only the first 10,050 users/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Page 201' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Page 400' })).not.toBeInTheDocument();
  });

  it.each([
    ['status=deactivated', '?status=deactivated&sort=newest'],
    ['emailVerified=false', '?emailVerified=false&sort=newest'],
  ])('starts with the filter the overview linked to (%s)', async (query, sent) => {
    search = query;
    window.history.replaceState(null, '', `/admin/users?${query}`);
    asAdmin();
    renderPage();

    await waitFor(() => {
      expect(requests).toEqual([sent]);
    });
    expect(window.location.search).toBe('');
  });

  it('tells an empty platform from a search that matches nothing', async () => {
    asAdmin({ users: [] });
    renderPage();
    expect(await screen.findByText('No users yet')).toBeVisible();

    type('zz');
    fireEvent.submit(searchField());
    expect(await screen.findByText('Nothing found')).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
    expect(await screen.findByText('No users yet')).toBeVisible();
    expect(searchField()).toHaveValue('');
  });

  it('shows the network text with a Retry that reads again', async () => {
    asAdmin();
    server.use(http.get('*/api/admin/users', () => HttpResponse.error(), { once: true }));
    renderPage();

    expect(await screen.findByRole('alert')).toHaveTextContent(/connection|network/i);
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('link', { name: 'Anna Petrova' })).toBeVisible();
    expect(requests).toHaveLength(2);
  });

  it('never says that somebody was last active in the future', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-20T10:00:00.000Z') });
    // Read just now, by an api whose clock is ahead, and ten minutes ago.
    const seen = (at: number) => [
      mockAdminUser(1, { lastActiveAt: new Date(at).toISOString() }),
      mockAdminUser(2, { lastActiveAt: new Date(at + 3_600_000).toISOString() }),
      mockAdminUser(3, { lastActiveAt: new Date(at - 600_000).toISOString() }),
    ];
    asAdmin({ users: seen(Date.now()) });
    renderPage();
    await screen.findByRole('link', { name: 'Person 1' });

    // Twenty minutes on, with the page's own clock not ticked yet.
    vi.setSystemTime(new Date('2026-11-20T10:20:00.000Z'));
    asAdmin({ users: seen(Date.now()), modeUntil: new Date(Date.now() + 3_600_000) });
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('As of Nov 20, 2026, 10:20 AM');

    const table = screen.getByRole('table');
    expect(within(table).getAllByText('now')).toHaveLength(2);
    expect(within(table).getByText('10 minutes ago')).toBeVisible();
    expect(within(table).queryByText(/^in /)).not.toBeInTheDocument();
  });

  it('keeps counting the time since somebody was active while the page stays open', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setInterval', 'clearInterval'],
      now: new Date('2026-11-20T10:00:00.000Z'),
    });
    asAdmin({
      users: [mockAdminUser(1, { lastActiveAt: '2026-11-20T09:50:00.000Z' })],
      modeUntil: new Date(Date.now() + 3_600_000),
    });
    renderPage();
    expect(await screen.findByText('10 minutes ago')).toBeVisible();

    act(() => {
      vi.advanceTimersByTime(5 * 60_000);
    });

    expect(screen.getByText('15 minutes ago')).toBeVisible();
    expect(requests).toHaveLength(1);
  });

  it('does not take the focus from where the admin went while a page was on its way', async () => {
    asAdmin({ users: many(60) });
    renderPage();
    await screen.findByRole('link', { name: 'Person 60' });
    const held = holdAnswer(() => HttpResponse.json({ items: [], total: 60 }));
    server.use(http.get('*/api/admin/users', held.handler));
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await held.asked;
    searchField().focus();

    held.answer();
    await waitFor(() => {
      expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'false');
    });

    expect(searchField()).toHaveFocus();
  });

  it('keeps the pager beside the Retry of a page that failed', async () => {
    asAdmin({ users: many(120) });
    renderPage();
    await screen.findByRole('link', { name: 'Person 120' });
    server.use(
      http.get('*/api/admin/users', () => new HttpResponse(null, { status: 500 }), { once: true }),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Page 2' }));

    expect(await screen.findByRole('button', { name: 'Retry' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Page 3' })).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Page 1' }));
    expect(await screen.findByRole('link', { name: 'Person 120' })).toBeVisible();
  });

  it('dims the old rows while the new page waits for the network', async () => {
    asAdmin({ users: many(60) });
    renderPage();
    await screen.findByRole('link', { name: 'Person 60' });
    expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'false');

    act(() => {
      onlineManager.setOnline(false);
    });
    await userEvent.click(screen.getByRole('button', { name: 'Page 2' }));

    expect(screen.getByRole('link', { name: 'Person 60' })).toBeVisible();
    expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true');
  });

  it('moves a focus that would be lost to the table, and says how many were found', async () => {
    asAdmin({ users: many(60) });
    renderPage();
    await screen.findByRole('link', { name: 'Person 60' });
    expect(screen.getByRole('status')).toHaveTextContent('Found: 60');
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByRole('link', { name: 'Person 10' });
    await waitFor(() => {
      expect(screen.getByRole('table')).toHaveFocus();
    });

    type('zz');
    fireEvent.submit(searchField());
    await user.click(await screen.findByRole('button', { name: 'Reset filters' }));
    await waitFor(() => {
      expect(screen.getByRole('table')).toHaveFocus();
    });
  });

  it('is usable with the keyboard', async () => {
    // Eighty real focus moves are the point of the test; on a loaded parallel run they need more
    // than Vitest's five-second default, without making the assertions themselves weaker.
    asAdmin({ users: many(60) });
    renderPage();
    await screen.findByRole('link', { name: 'Person 60' });
    const user = userEvent.setup();
    const reached = new Set<Element>();
    for (let i = 0; i < 80; i += 1) {
      await user.tab();
      if (document.activeElement) reached.add(document.activeElement);
    }

    for (const element of [
      searchField(),
      ...['Status', 'Email confirmed', '2FA', 'Sort by'].map((name) =>
        screen.getByRole('button', { name }),
      ),
      screen.getByRole('link', { name: 'Person 60' }),
      screen.getByRole('button', { name: 'Page 2' }),
    ]) {
      expect(reached).toContain(element);
    }
  }, 15_000);

  it('shows nothing of an answer that arrives after another account signed in', async () => {
    startTestSession();
    asAdmin();
    const held = holdAnswer(() =>
      HttpResponse.json({ items: [{ ...mockAdminUser(9, { name: 'Late Answer' }) }], total: 1 }),
    );
    server.use(http.get('*/api/admin/users', held.handler));
    const { queryClient } = renderPage();
    await held.asked;

    await leaveFromAnotherTab({ queryClient, nextUserSignsIn: true });
    held.answer();
    await act(() => new Promise((resolve) => setImmediate(resolve)));

    expect(screen.queryByText('Late Answer')).not.toBeInTheDocument();
  });
});

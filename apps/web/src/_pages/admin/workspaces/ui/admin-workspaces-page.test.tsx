import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdminHandlers, mockAdminWorkspace, type MockAdminOptions } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, renderWithApi, type RenderWithApiOptions } from '@/shared/lib/testing';
import { AdminWorkspacesPage } from './admin-workspaces-page';

const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000);
const asAdmin = (options: MockAdminOptions = {}) => {
  server.use(...createAdminHandlers({ role: 'platform_admin', modeUntil: inAnHour(), ...options }));
};
/** 120 workspaces: three pages of the newest first, "Team 120" on top. */
const many = () => Array.from({ length: 120 }, (_, i) => mockAdminWorkspace(i + 1));

let requests: URLSearchParams[] = [];
beforeEach(() => {
  requests = [];
  server.events.on('request:start', ({ request }) => {
    const url = new URL(request.url);
    if (url.pathname === '/api/admin/workspaces') requests.push(url.searchParams);
  });
});
afterEach(() => {
  server.events.removeAllListeners();
  vi.useRealTimers();
});

const renderPage = (options: RenderWithApiOptions = {}) =>
  renderWithApi(<AdminWorkspacesPage />, options);

const link = (name: string) => screen.findByRole('link', { name });
const loadMore = () => userEvent.click(screen.getByRole('button', { name: 'Load more' }));
const refresh = () => userEvent.click(screen.getByRole('button', { name: 'Refresh' }));

/** The api's 400 to a page after the first one. */
const refuseCursor = (path: string) => {
  server.use(
    http.get('*/api/admin/workspaces', ({ request }) =>
      new URL(request.url).searchParams.has('cursor')
        ? HttpResponse.json(
            {
              statusCode: 400,
              code: 'validation.failed',
              message: 'Validation failed',
              issues: [{ path, code: 'validation.invalid_value', message: 'No such row' }],
            },
            { status: 400 },
          )
        : undefined,
    ),
  );
};

describe('AdminWorkspacesPage', () => {
  it('shows the workspaces with their counts and a link to each card', async () => {
    asAdmin();
    renderPage();

    const row = (await link('Acme')).closest('tr')!;
    expect(within(row).getByRole('link')).toHaveAttribute(
      'href',
      '/admin/workspaces/019a8f00-0000-7000-8000-dd0000000001',
    );
    expect(within(row).getByText('12')).toBeVisible();
    expect(within(row).getByText('3 GB')).toBeVisible();
    expect(screen.getByRole('table', { name: 'Workspaces of the platform' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /state|status/i })).not.toBeInTheDocument();
  });

  it('does not read again on focus, reconnect or remount', async () => {
    asAdmin();
    const { queryClient, unmount } = renderPage();
    await link('Acme');
    const comeBack = () =>
      act(async () => {
        window.dispatchEvent(new Event('offline'));
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
      });

    await comeBack();
    unmount();
    renderPage({ queryClient });
    await link('Acme');
    await comeBack();

    expect(queryClient.isFetching()).toBe(0);
    expect(requests).toHaveLength(1);
  });

  it('refreshes three loaded pages with one request for the first', async () => {
    asAdmin({ workspaces: many() });
    renderPage();
    await link('Team 120');
    await loadMore();
    await link('Team 70');
    await loadMore();
    await link('Team 1');
    expect(requests).toHaveLength(3);

    await refresh();

    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'Team 1' })).not.toBeInTheDocument();
    });
    expect(await link('Team 120')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Load more' })).toBeVisible();
    expect(requests).toHaveLength(4);
    expect(requests[3]!.has('cursor')).toBe(false);
  });

  it('neither repeats nor restarts a read that is under way when Refresh is pressed again', async () => {
    asAdmin();
    renderPage();
    await link('Acme');
    const held = holdAnswer(() => HttpResponse.json({ items: [], nextCursor: null }));
    server.use(http.get('*/api/admin/workspaces', held.handler));
    const button = screen.getByRole('button', { name: 'Refresh' });

    fireEvent.click(button);
    await held.asked;
    await userEvent.click(button);
    held.answer();

    expect(await screen.findByText('No workspaces yet')).toBeVisible();
    expect(requests).toHaveLength(2);
  });

  it('moves the focus to the table after the last Load more', async () => {
    asAdmin({ workspaces: many() });
    renderPage();
    await link('Team 120');
    await loadMore();
    await link('Team 70');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Load more' })).toHaveFocus();
    });
    await loadMore();
    await link('Team 1');

    await waitFor(() => {
      expect(screen.getByRole('table')).toHaveFocus();
    });
    expect(screen.getByText('Shown: 120')).toHaveAttribute('role', 'status');
  });

  it('leaves another list alone when the next page of the one left behind is dropped', async () => {
    asAdmin({ workspaces: many() });
    renderPage();
    await link('Team 120');
    // The newest first: its cursor is gone twice, and it stays with that error.
    refuseCursor('cursor');
    await loadMore();
    await screen.findByText(/list has changed/);
    await link('Team 120');
    await loadMore();
    await screen.findByRole('button', { name: 'Retry' });
    const sortBy = async (name: string) => {
      await userEvent.click(screen.getByRole('button', { name: 'Sort by' }));
      await userEvent.click(screen.getByRole('option', { name }));
    };

    await sortBy('Name');
    await link('Team 1');
    const held = holdAnswer(() => HttpResponse.json({ items: [], nextCursor: null }));
    server.use(http.get('*/api/admin/workspaces', held.handler));
    await loadMore();
    await held.asked;
    await sortBy('Newest first');
    held.answer();
    await screen.findByRole('button', { name: 'Retry' });
    const asked = requests.length;

    // The list by name is still in the cache: nothing threw it away.
    await sortBy('Name');
    expect(await link('Team 1')).toBeVisible();
    expect(requests).toHaveLength(asked);
  });

  it('starts over once when the cursor is gone, and shows an error the second time', async () => {
    asAdmin({ workspaces: many() });
    renderPage();
    await link('Team 120');
    refuseCursor('cursor');

    await loadMore();
    expect(await screen.findByText('The list has changed. Shown from the start.')).toBeVisible();
    await waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    expect(requests[2]!.has('cursor')).toBe(false);
    expect(await link('Team 120')).toBeVisible();

    await loadMore();
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Team 120' })).toBeVisible();
    expect(requests).toHaveLength(4);
  });

  it('shows any other 400 of a next page as an error, without starting over', async () => {
    asAdmin({ workspaces: many() });
    renderPage();
    await link('Team 120');
    refuseCursor('limit');

    await loadMore();

    expect(await screen.findByRole('button', { name: 'Retry' })).toBeVisible();
    expect(screen.queryByText(/list has changed/)).not.toBeInTheDocument();
    expect(requests).toHaveLength(2);
  });

  it('sends the search after the pause or on Enter', async () => {
    asAdmin();
    renderPage();
    await link('Acme');
    const field = screen.getByRole('searchbox', { name: 'Search by name or address' });

    fireEvent.change(field, { target: { value: 'lab' } });
    fireEvent.submit(field);

    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'Acme' })).not.toBeInTheDocument();
    });
    expect(requests.map((params) => params.get('q'))).toEqual([null, 'lab']);
    expect(window.location.href).not.toContain('lab');
  });

  it('applies the dates by the button and refuses an empty period', async () => {
    asAdmin();
    renderPage();
    await link('Acme');
    const from = screen.getByLabelText('Created from');
    const to = screen.getByLabelText('Created before');

    fireEvent.change(from, { target: { value: '2026-02-01T00:00' } });
    fireEvent.change(to, { target: { value: '2026-01-01T00:00' } });
    await userEvent.click(screen.getByRole('button', { name: 'Apply dates' }));
    expect(screen.getByText(/^Check the dates/)).toBeVisible();
    expect(requests).toHaveLength(1);

    fireEvent.change(to, { target: { value: '2026-03-01T00:00' } });
    await userEvent.click(screen.getByRole('button', { name: 'Apply dates' }));
    expect(await screen.findByText('Nothing found')).toBeVisible();
    expect(requests[1]!.get('createdFrom')).toBe(new Date('2026-02-01T00:00').toISOString());
    expect(requests[1]!.get('createdTo')).toBe(new Date('2026-03-01T00:00').toISOString());

    await userEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
    expect(await link('Acme')).toBeVisible();
    expect(from).toHaveValue('');
  });

  it('draws a workspace that came again on a later page once, with its newer figures', async () => {
    asAdmin({ workspaces: many() });
    renderPage();
    await link('Team 120');
    server.use(
      http.get('*/api/admin/workspaces', () =>
        HttpResponse.json({
          items: [
            { ...mockAdminWorkspace(120, { memberCount: 77 }), owners: undefined },
            mockAdminWorkspace(500, { name: 'Another' }),
          ],
          nextCursor: null,
        }),
      ),
    );

    await loadMore();
    await link('Another');

    expect(screen.getAllByRole('link', { name: 'Team 120' })).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Team 120' }).closest('tr')).toHaveTextContent('77');
    expect(screen.getByText('Shown: 51')).toBeInTheDocument();
  });

  it.each([
    ['Name', 'name'],
    ['Most members', 'members'],
    ['Most file storage', 'storage'],
  ])('warns that a workspace that moves can be missed: %s', async (option, sort) => {
    asAdmin();
    renderPage();
    await link('Acme');
    const note = screen.getByText(/changes its place while you page can be missed/);
    expect(note).toHaveClass('invisible');

    await userEvent.click(screen.getByRole('button', { name: 'Sort by' }));
    await userEvent.click(screen.getByRole('option', { name: option }));

    expect(note).not.toHaveClass('invisible');
    await waitFor(() => {
      expect(requests.at(-1)!.get('sort')).toBe(sort);
    });
  });

  it('pages a list ordered by name with the api cursor', async () => {
    const names = Array.from({ length: 60 }, (_, i) =>
      mockAdminWorkspace(i + 1, { name: `\u0416 ${String(i + 1).padStart(2, '0')}` }),
    );
    asAdmin({ workspaces: names });
    renderPage();
    await link('\u0416 60');
    await userEvent.click(screen.getByRole('button', { name: 'Sort by' }));
    await userEvent.click(screen.getByRole('option', { name: 'Name' }));
    await link('\u0416 01');

    await loadMore();

    expect(await link('\u0416 60')).toBeVisible();
    expect(requests.at(-1)!.get('cursor')).toMatch(/^w\.[A-Za-z0-9_-]+$/);
  });

  it('dates the list by its first page, not by the last one loaded', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-20T10:00:00.000Z') });
    asAdmin({ workspaces: many(), modeUntil: new Date(Date.now() + 3_600_000) });
    renderPage();
    await link('Team 120');

    vi.setSystemTime(new Date('2026-11-20T10:20:00.000Z'));
    await loadMore();
    await link('Team 70');

    expect(screen.getByText('As of Nov 20, 2026, 10:00 AM')).toBeVisible();
  });

  it('does not take the focus from where the admin went while a page was on its way', async () => {
    asAdmin({ workspaces: many() });
    renderPage();
    await link('Team 120');
    const held = holdAnswer(() => HttpResponse.json({ items: [], nextCursor: null }));
    server.use(http.get('*/api/admin/workspaces', held.handler));
    await loadMore();
    await held.asked;
    const field = screen.getByRole('searchbox');
    field.focus();

    held.answer();
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /load/i })).not.toBeInTheDocument();
    });

    expect(field).toHaveFocus();
  });

  it('sends no period the api would refuse', async () => {
    asAdmin();
    renderPage();
    await link('Acme');

    fireEvent.change(screen.getByLabelText('Created from'), {
      target: { value: '12026-01-01T00:00' },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Apply dates' }));

    expect(screen.getByText(/^Check the dates/)).toBeVisible();
    expect(requests).toHaveLength(1);
  });

  it('says when there are no workspaces', async () => {
    asAdmin({ workspaces: [] });
    renderPage();
    expect(await screen.findByText('No workspaces yet')).toBeVisible();
  });
});

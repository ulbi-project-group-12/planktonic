import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '@/shared/api';
import { createAdminHandlers } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { AdminOverviewPage } from './admin-overview-page';

beforeEach(() => {
  server.use(
    ...createAdminHandlers({ role: 'platform_admin', modeUntil: new Date(Date.now() + 3_600_000) }),
  );
});

let reads = 0;
beforeEach(() => {
  reads = 0;
  server.events.on('request:start', ({ request }) => {
    if (new URL(request.url).pathname === '/api/admin/stats') reads += 1;
  });
});
afterEach(() => {
  server.events.removeAllListeners();
  vi.useRealTimers();
});

describe('AdminOverviewPage', () => {
  it('counts only when asked: not on focus, reconnect or remount', async () => {
    const { queryClient, unmount } = renderWithApi(<AdminOverviewPage />);
    await screen.findByText('1,234');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 120_000 });
    const comeBack = () =>
      act(async () => {
        window.dispatchEvent(new Event('offline'));
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
      });

    await comeBack();
    unmount();
    renderWithApi(<AdminOverviewPage />, { queryClient });
    await comeBack();

    expect(queryClient.isFetching()).toBe(0);
    expect(reads).toBe(1);
  });

  it('does not read counters that failed again on a return to the page', async () => {
    server.use(http.get('*/api/admin/stats', () => new HttpResponse(null, { status: 500 })));
    const { queryClient, unmount } = renderWithApi(<AdminOverviewPage />);
    await screen.findByRole('alert');

    unmount();
    renderWithApi(<AdminOverviewPage />, { queryClient });

    expect(await screen.findByRole('alert')).toBeVisible();
    expect(queryClient.isFetching()).toBe(0);
    expect(reads).toBe(1);
  });

  it('puts the failure of a refresh under the tiles, so that no link moves', async () => {
    renderWithApi(<AdminOverviewPage />);
    await screen.findByText('1,234');
    server.use(http.get('*/api/admin/stats', () => new HttpResponse(null, { status: 500 })));

    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    const alert = await screen.findByRole('alert');
    const tiles = screen.getByRole('list');
    expect(tiles.compareDocumentPosition(alert)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('does not repeat counters that failed, with the retries the app has', async () => {
    server.use(http.get('*/api/admin/stats', () => new HttpResponse(null, { status: 500 })));
    renderWithApi(<AdminOverviewPage />, { queryClient: createQueryClient() });

    expect(await screen.findByRole('alert')).toBeVisible();
    expect(reads).toBe(1);
  });

  it('shows the counters, with links to the lists and their filters', async () => {
    renderWithApi(<AdminOverviewPage />);

    expect(await screen.findByText('1,234')).toBeVisible();
    expect(screen.getByText('5 GB')).toBeVisible();
    expect(screen.getByText('As of Nov 20, 2026, 10:00 AM')).toBeVisible();
    for (const [name, href] of [
      [/^Workspaces/, '/admin/workspaces'],
      [/^Users/, '/admin/users'],
      [/^Deactivated/, '/admin/users?status=deactivated'],
      [/^Email not confirmed/, '/admin/users?emailVerified=false'],
    ] as const) {
      expect(screen.getByRole('link', { name })).toHaveAttribute('href', href);
    }
    expect(screen.queryByText(/suspended/i)).not.toBeInTheDocument();
  });

  it('shows an error with a Retry, then the numbers', async () => {
    server.use(
      http.get('*/api/admin/stats', () => new HttpResponse(null, { status: 500 }), { once: true }),
    );
    renderWithApi(<AdminOverviewPage />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the data');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.getByText('1,234')).toBeVisible();
    });
  });
});

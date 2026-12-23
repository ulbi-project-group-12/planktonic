import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { createAdminHandlers } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { AdminOverviewPage } from './admin-overview-page';

beforeEach(() => {
  server.use(
    ...createAdminHandlers({ role: 'platform_admin', modeUntil: new Date(Date.now() + 3_600_000) }),
  );
});

describe('AdminOverviewPage', () => {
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

import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdminHandlers } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, type RenderWithApiOptions } from '@/shared/lib/testing';
import { AdminUserPage } from './admin-user-page';

const ANNA = '019a8f00-0000-7000-8000-cc0000000001';
let userId = ANNA;
vi.mock('next/navigation', () => ({ useParams: () => ({ userId }) }));

const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000);

let reads = 0;
beforeEach(() => {
  userId = ANNA;
  reads = 0;
  server.use(...createAdminHandlers({ role: 'platform_admin', modeUntil: inAnHour() }));
  server.events.on('request:start', ({ request }) => {
    if (new URL(request.url).pathname.startsWith('/api/admin/users/')) reads += 1;
  });
});
afterEach(() => {
  server.events.removeAllListeners();
});

const renderCard = (options: RenderWithApiOptions = {}) =>
  renderWithApi(<AdminUserPage />, options);

describe('AdminUserPage', () => {
  it('shows the account, the ways to sign in, the workspaces and the sessions', async () => {
    renderCard();

    expect(await screen.findByRole('heading', { name: 'Anna Petrova' })).toBeVisible();
    expect(screen.getByText('anna@example.com')).toBeVisible();
    expect(screen.getByText('Europe/Berlin')).toBeVisible();
    expect(screen.getByText('github: anna-p')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Acme' })).toHaveAttribute(
      'href',
      '/admin/workspaces/019a8f00-0000-7000-8000-dd0000000001',
    );
    expect(screen.getByText('Owner')).toBeVisible();
    expect(screen.getByText('This session')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to users' })).toHaveAttribute(
      'href',
      '/admin/users',
    );
  });

  it('says so when there are no sessions and names the day of deactivation', async () => {
    userId = '019a8f00-0000-7000-8000-cc0000000003';
    renderCard();

    expect(await screen.findByText('No live sessions')).toBeVisible();
    expect(screen.getByText('Deactivated on Oct 2, 2026, 12:00 PM')).toBeVisible();
  });

  it('reads the card once, whatever the window does, until Refresh', async () => {
    const { queryClient, unmount } = renderCard();
    await screen.findByRole('heading', { name: 'Anna Petrova' });
    server.use(
      http.get('*/api/admin/users/:id', () => new HttpResponse(null, { status: 500 }), {
        once: true,
      }),
    );
    // A failed refresh leaves the data invalidated: still nothing may read it again by itself.
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByRole('alert');

    const comeBack = () =>
      act(async () => {
        window.dispatchEvent(new Event('offline'));
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
      });
    await comeBack();
    unmount();
    renderCard({ queryClient });
    await comeBack();

    expect(queryClient.isFetching()).toBe(0);
    expect(reads).toBe(2);
  });

  it('says there is no such user for a card that does not exist', async () => {
    userId = '019a8f00-0000-7000-8000-00000000ffff';
    renderCard();

    expect(await screen.findByText('There is no such user')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to users' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Refresh' })).not.toBeInTheDocument();
  });

  it('offers no Retry when 2FA was taken off the account', async () => {
    server.use(
      http.get('*/api/admin/users/:id', () =>
        HttpResponse.json(
          { statusCode: 403, code: 'platform.two_factor_required', message: 'x' },
          { status: 403 },
        ),
      ),
    );
    renderCard();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Turn on two-factor authentication to open the platform admin.',
    );
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(reads).toBe(1);
  });
});

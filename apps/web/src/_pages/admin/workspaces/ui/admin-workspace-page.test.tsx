import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdminHandlers } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { AdminWorkspacePage } from './admin-workspace-page';

const ACME = '019a8f00-0000-7000-8000-dd0000000001';
let workspaceId = ACME;
vi.mock('next/navigation', () => ({ useParams: () => ({ workspaceId }) }));

beforeEach(() => {
  workspaceId = ACME;
  server.use(
    ...createAdminHandlers({ role: 'platform_admin', modeUntil: new Date(Date.now() + 3_600_000) }),
  );
});

describe('AdminWorkspacePage', () => {
  it('shows the counts, the owners and what the members number includes', async () => {
    renderWithApi(<AdminWorkspacePage />);

    expect(await screen.findByRole('heading', { name: 'Acme' })).toBeVisible();
    expect(screen.getByText('3 GB')).toBeVisible();
    expect(screen.getByText(/Includes deactivated accounts/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Anna Petrova' })).toHaveAttribute(
      'href',
      '/admin/users/019a8f00-0000-7000-8000-cc0000000001',
    );
    expect(screen.getByRole('link', { name: 'Clara Gone' }).closest('li')).toHaveTextContent(
      'Deactivated',
    );
    expect(screen.getByRole('link', { name: 'Anna Petrova' }).closest('li')).not.toHaveTextContent(
      'Deactivated',
    );
  });

  it('says there is no such workspace for a card that does not exist', async () => {
    workspaceId = '019a8f00-0000-7000-8000-00000000ffff';
    renderWithApi(<AdminWorkspacePage />, { locale: 'ru' });

    expect(await screen.findByText('Такого пространства нет')).toBeVisible();
    expect(screen.getByRole('link', { name: 'К списку пространств' })).toBeVisible();
  });
});

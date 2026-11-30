import { screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { WorkspaceInviteAction } from './workspace-invite-action';

function mockRole(role: 'OWNER' | 'ADMIN' | 'MEMBER') {
  server.use(
    http.get('*/api/workspaces/:slug', ({ params }) =>
      HttpResponse.json({
        id: '019a8f00-0000-7000-8000-000000000004',
        name: 'My team',
        slug: String(params.slug),
        role,
        canCreateProject: role !== 'MEMBER',
      }),
    ),
  );
}

describe('WorkspaceInviteAction', () => {
  it.each(['OWNER', 'ADMIN'] as const)(
    'gives the %s a link to the active invitations',
    async (role) => {
      mockRole(role);
      renderWithApi(<WorkspaceInviteAction workspaceSlug="my-team" />, { locale: 'ru' });

      expect(await screen.findByRole('link', { name: 'Активные приглашения' })).toHaveAttribute(
        'href',
        '/workspaces/my-team/members',
      );
      expect(screen.getByRole('button', { name: 'Пригласить' })).toBeVisible();
    },
  );

  it('shows a member neither the invite button nor the link', async () => {
    mockRole('MEMBER');
    const { queryClient } = renderWithApi(<WorkspaceInviteAction workspaceSlug="my-team" />, {
      locale: 'ru',
    });

    await vi.waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(screen.queryByRole('link', { name: 'Активные приглашения' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Пригласить' })).not.toBeInTheDocument();
  });

  it('speaks English in English', async () => {
    mockRole('OWNER');
    renderWithApi(<WorkspaceInviteAction workspaceSlug="my-team" />);

    expect(await screen.findByRole('link', { name: 'Active invitations' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Invite' })).toBeVisible();
  });
});

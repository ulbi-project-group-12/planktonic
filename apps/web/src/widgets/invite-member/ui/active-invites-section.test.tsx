import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { createFormatter } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import type { InviteList200Item } from '@/shared/api';
import { formats } from '@/shared/i18n';
import { renderWithApi } from '@/shared/lib/testing';
import { browserTimeZone, formatInviteExpiresAt } from '../model/invite-time';
import { ActiveInvitesSection } from './active-invites-section';

const memberInvite: InviteList200Item = {
  id: '019a8f00-0000-7000-8000-000000000101',
  role: 'MEMBER',
  createdAt: '2026-11-26T10:00:00.000Z',
  expiresAt: '2026-11-27T10:00:00.000Z',
  createdBy: { id: '019a8f00-0000-7000-8000-000000000102', name: 'Ada' },
};

const adminInvite: InviteList200Item = {
  id: '019a8f00-0000-7000-8000-000000000103',
  role: 'ADMIN',
  createdAt: '2026-11-26T11:00:00.000Z',
  expiresAt: '2026-11-27T11:00:00.000Z',
  createdBy: { id: '019a8f00-0000-7000-8000-000000000104', name: 'Grace' },
};

function mockInvites(initial: InviteList200Item[]) {
  const invites = [...initial];
  server.use(
    http.get('*/api/workspaces/:slug/invites', () => HttpResponse.json(invites)),
    http.post('*/api/invites/:inviteId/revoke', ({ params }) => {
      const index = invites.findIndex((invite) => invite.id === params.inviteId);
      if (index === -1) {
        return HttpResponse.json(
          { statusCode: 404, message: 'Invite not found', error: 'Not Found' },
          { status: 404 },
        );
      }
      invites.splice(index, 1);
      return new HttpResponse(null, { status: 204 });
    }),
  );
}

function rowOf(text: string) {
  const row = screen.getByText(text).closest('[role="row"]');
  expect(row).not.toBeNull();
  return row as HTMLElement;
}

describe('ActiveInvitesSection', () => {
  it('lists roles, creators and expiration dates of active invitations', async () => {
    mockInvites([memberInvite, adminInvite]);
    renderWithApi(<ActiveInvitesSection workspaceSlug="my-team" />, { locale: 'ru' });

    expect(await screen.findByText('Ada')).toBeVisible();
    expect(screen.getByText('Grace')).toBeVisible();
    expect(screen.getByText('Участник')).toBeVisible();
    expect(screen.getByText('Админ')).toBeVisible();
    expect(
      screen.getByText(
        formatInviteExpiresAt(
          createFormatter({ locale: 'ru', formats, timeZone: 'UTC' }),
          memberInvite.expiresAt,
          new Date(),
          browserTimeZone(),
        ),
      ),
    ).toBeVisible();
    expect(screen.getByRole('columnheader', { name: 'Действует до' })).toBeVisible();
    expect(screen.getByText('2')).toBeVisible();
  });

  it('shows an empty state without a count when there are no active invitations', async () => {
    mockInvites([]);
    renderWithApi(<ActiveInvitesSection workspaceSlug="my-team" />, { locale: 'ru' });

    expect(await screen.findByText('Нет активных приглашений')).toBeVisible();
    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });

  it('asks for confirmation and removes the revoked invitation from the list', async () => {
    mockInvites([memberInvite, adminInvite]);
    const user = userEvent.setup();
    renderWithApi(<ActiveInvitesSection workspaceSlug="my-team" />, { locale: 'ru' });

    await screen.findByText('Ada');
    await user.click(within(rowOf('Ada')).getByRole('button', { name: /^Отозвать приглашение/ }));

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Отозвать приглашение?');
    expect(dialog).toHaveTextContent('Ссылка для роли «Участник» перестанет работать.');
    await user.click(within(dialog).getByRole('button', { name: 'Отозвать' }));

    await waitFor(() => {
      expect(screen.queryByText('Ada')).not.toBeInTheDocument();
    });
    expect(screen.getByText('Grace')).toBeVisible();
    expect(screen.getByText('1')).toBeVisible();
  });

  it('keeps the invitation when the confirmation is cancelled', async () => {
    mockInvites([memberInvite]);
    const user = userEvent.setup();
    renderWithApi(<ActiveInvitesSection workspaceSlug="my-team" />, { locale: 'ru' });

    await screen.findByText('Ada');
    await user.click(within(rowOf('Ada')).getByRole('button', { name: /^Отозвать приглашение/ }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Отмена' }),
    );

    expect(screen.getByText('Ada')).toBeVisible();
  });

  it('shows an error and keeps the row when revocation fails', async () => {
    mockInvites([memberInvite]);
    server.use(
      http.post('*/api/invites/:inviteId/revoke', () =>
        HttpResponse.json({ statusCode: 500, message: 'Server error' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<ActiveInvitesSection workspaceSlug="my-team" />, { locale: 'ru' });

    await screen.findByText('Ada');
    await user.click(within(rowOf('Ada')).getByRole('button', { name: /^Отозвать приглашение/ }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Отозвать' }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось отозвать приглашение');
    expect(screen.getByText('Ada')).toBeVisible();
  });
});

describe('ActiveInvitesSection — in English', () => {
  it('lists the invitations with English roles, headers and dates', async () => {
    mockInvites([memberInvite, adminInvite]);
    renderWithApi(<ActiveInvitesSection workspaceSlug="my-team" />);

    expect(await screen.findByText('Ada')).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Active invitations' })).toBeVisible();
    expect(screen.getByRole('columnheader', { name: 'Created by' })).toBeVisible();
    expect(screen.getByRole('columnheader', { name: 'Valid until' })).toBeVisible();
    expect(within(rowOf('Ada')).getByText('Member')).toBeVisible();
    expect(within(rowOf('Grace')).getByText('Admin')).toBeVisible();
    expect(
      screen.getByText(
        formatInviteExpiresAt(
          createFormatter({ locale: 'en', formats, timeZone: 'UTC' }),
          memberInvite.expiresAt,
          new Date(),
          browserTimeZone(),
        ),
      ),
    ).toBeVisible();
  });

  it('confirms the revocation in English', async () => {
    mockInvites([adminInvite]);
    const user = userEvent.setup();
    renderWithApi(<ActiveInvitesSection workspaceSlug="my-team" />);

    await screen.findByText('Grace');
    await user.click(
      within(rowOf('Grace')).getByRole('button', {
        name: 'Revoke the invitation for the Admin role',
      }),
    );

    const dialog = await screen.findByRole('dialog', { name: 'Revoke the invitation?' });
    expect(dialog).toHaveTextContent('The link for the “Admin” role will stop working.');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeVisible();
  });
});

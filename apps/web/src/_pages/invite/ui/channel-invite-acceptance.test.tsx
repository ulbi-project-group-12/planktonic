import { ChannelInviteParamsSchema } from '@app/contracts';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { ChannelInviteAcceptance } from './channel-invite-acceptance';

const replace = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
}));

const slug = 'demo-hq';
const channelId = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e01';
const inviteId = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e02';
const acceptUrl = `*/api/workspaces/${slug}/channels/${channelId}/invites/${inviteId}/accept`;

describe('ChannelInviteAcceptance', () => {
  it('accepts the invitation and opens the joined channel', async () => {
    const accept = vi.fn(() =>
      HttpResponse.json({ id: channelId, name: 'релизы', description: '', type: 'PRIVATE' }),
    );
    server.use(http.post(acceptUrl, accept));
    const user = userEvent.setup();
    renderWithApi(
      <ChannelInviteAcceptance
        {...ChannelInviteParamsSchema.parse({ slug, channelId, inviteId })}
      />,
      { locale: 'ru' },
    );

    expect(accept).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Принять приглашение' }));
    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith(`/workspaces/${slug}/channels/${channelId}`);
    });
  });

  it.each([
    [404, 'Приглашение недоступно'],
    [410, 'Срок действия приглашения истёк'],
  ])('shows the error for status %s', async (status, message) => {
    replace.mockClear();
    server.use(http.post(acceptUrl, () => HttpResponse.json({}, { status })));
    const user = userEvent.setup();
    renderWithApi(
      <ChannelInviteAcceptance
        {...ChannelInviteParamsSchema.parse({ slug, channelId, inviteId })}
      />,
      { locale: 'ru' },
    );

    const accept = screen.getByRole('button', { name: 'Принять приглашение' });
    await user.click(accept);
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(accept).toBeDisabled();
    expect(replace).not.toHaveBeenCalled();
  });
});

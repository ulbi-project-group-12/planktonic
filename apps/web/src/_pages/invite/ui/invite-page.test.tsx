import { act, screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { PENDING_INVITE_EVENT, savePendingInvite } from '@/shared/config';
import { renderWithApi } from '@/shared/lib/testing';
import { InvitePage } from './invite-page';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

describe('InvitePage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('opens the invitation kept by the layout', async () => {
    savePendingInvite('invite-token-0123456789abcdefghij');
    server.use(
      http.post('/api/invites/preview', () =>
        HttpResponse.json({ workspaceName: 'Demo HQ', workspaceSlug: 'demo-hq', role: 'MEMBER' }),
      ),
    );
    renderWithApi(<InvitePage />, { locale: 'en' });

    expect(await screen.findByText('Demo HQ')).toBeInTheDocument();
  });

  it('says the link is missing when no invitation was kept', async () => {
    renderWithApi(<InvitePage />, { locale: 'en' });

    expect(
      await screen.findByText('Open the link from your invitation again, or ask for a new one.'),
    ).toBeInTheDocument();
  });

  it('switches to an invitation the layout captures later in the same tab', async () => {
    server.use(
      http.post('/api/invites/preview', () =>
        HttpResponse.json({ workspaceName: 'Later HQ', workspaceSlug: 'later-hq', role: 'ADMIN' }),
      ),
    );
    renderWithApi(<InvitePage />, { locale: 'en' });
    await screen.findByText('Open the link from your invitation again, or ask for a new one.');

    act(() => {
      savePendingInvite('later-invite-token-0123456789abcdef');
      window.dispatchEvent(new Event(PENDING_INVITE_EVENT));
    });
    expect(await screen.findByText('Later HQ')).toBeInTheDocument();
  });
});

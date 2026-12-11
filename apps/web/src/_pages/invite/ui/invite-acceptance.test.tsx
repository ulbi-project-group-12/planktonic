import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkspaceListQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { readPendingInvite, savePendingInvite } from '@/shared/config';
import { renderWithApi } from '@/shared/lib/testing';
import { InviteAcceptance } from './invite-acceptance';

const push = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

describe('InviteAcceptance', () => {
  beforeEach(() => {
    push.mockClear();
  });

  it('shows a skeleton while the invite loads', () => {
    server.use(http.post('/api/invites/preview', () => new Promise(() => {})));
    renderWithApi(<InviteAcceptance token="tok" />, { locale: 'ru' });
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('shows the workspace name and role, then joins on «Присоединиться»', async () => {
    const user = userEvent.setup();
    server.use(
      http.post('/api/invites/preview', () =>
        HttpResponse.json({
          workspaceName: 'Demo HQ',
          workspaceSlug: 'demo-hq',
          role: 'MEMBER',
        }),
      ),
      http.post('/api/invites/accept', () =>
        HttpResponse.json({ workspaceSlug: 'demo-hq', outcome: 'joined' }),
      ),
    );
    renderWithApi(<InviteAcceptance token="tok42" />, { locale: 'ru' });

    expect(await screen.findByText('Demo HQ')).toBeInTheDocument();
    expect(screen.getByText('Ваша роль: Участник')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Присоединиться' }));
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/workspaces/demo-hq');
    });
  });

  it('does not flash the dead-link notice while navigating after accept', async () => {
    const user = userEvent.setup();
    let gets = 0;
    server.use(
      http.post('/api/invites/preview', () => {
        gets += 1;
        // First load: valid invite. The refetch after accept: consumed → 410.
        return gets === 1
          ? HttpResponse.json({
              workspaceName: 'Demo HQ',
              workspaceSlug: 'demo-hq',
              role: 'MEMBER',
            })
          : HttpResponse.json({ statusCode: 410 }, { status: 410 });
      }),
      http.post('/api/invites/accept', () =>
        HttpResponse.json({ workspaceSlug: 'demo-hq', outcome: 'joined' }),
      ),
    );
    renderWithApi(<InviteAcceptance token="tok9" />, { locale: 'ru' });
    await screen.findByText('Demo HQ');

    await user.click(screen.getByRole('button', { name: 'Присоединиться' }));
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/workspaces/demo-hq');
    });
    // The post-accept refetch of the consumed invite settled — and still no dead-link notice.
    await waitFor(() => {
      expect(gets).toBe(2);
    });
    expect(screen.getByText('Открываем пространство…')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('marks the cached workspace list stale after the join', async () => {
    const user = userEvent.setup();
    server.use(
      http.post('/api/invites/preview', () =>
        HttpResponse.json({ workspaceName: 'Demo HQ', workspaceSlug: 'demo-hq', role: 'MEMBER' }),
      ),
      http.post('/api/invites/accept', () =>
        HttpResponse.json({ workspaceSlug: 'demo-hq', outcome: 'joined' }),
      ),
    );
    const { queryClient } = renderWithApi(<InviteAcceptance token="tok7" />, { locale: 'ru' });
    // The list was loaded before the join and does not have the new workspace.
    queryClient.setQueryData(getWorkspaceListQueryKey(), []);
    await screen.findByText('Demo HQ');

    await user.click(screen.getByRole('button', { name: 'Присоединиться' }));

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/workspaces/demo-hq');
    });
    expect(queryClient.getQueryState(getWorkspaceListQueryKey())?.isInvalidated).toBe(true);
  });

  it('shows the dead-link notice when the link was used between the load and the click', async () => {
    const user = userEvent.setup();
    server.use(
      http.post('/api/invites/preview', () =>
        HttpResponse.json({ workspaceName: 'Demo HQ', workspaceSlug: 'demo-hq', role: 'MEMBER' }),
      ),
      http.post('/api/invites/accept', () =>
        HttpResponse.json(
          { statusCode: 410, code: 'invite.consumed', message: 'Gone', error: 'Gone' },
          { status: 410 },
        ),
      ),
    );
    renderWithApi(<InviteAcceptance token="tok410" />, { locale: 'ru' });
    await screen.findByText('Demo HQ');

    await user.click(screen.getByRole('button', { name: 'Присоединиться' }));

    expect(await screen.findByText(/Ссылка уже использована/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Присоединиться' })).not.toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it('keeps the join button on a transient accept error', async () => {
    const user = userEvent.setup();
    server.use(
      http.post('/api/invites/preview', () =>
        HttpResponse.json({ workspaceName: 'Demo HQ', workspaceSlug: 'demo-hq', role: 'MEMBER' }),
      ),
      http.post('/api/invites/accept', () =>
        HttpResponse.json({ statusCode: 503 }, { status: 503 }),
      ),
    );
    renderWithApi(<InviteAcceptance token="tok503" />, { locale: 'ru' });
    await screen.findByText('Demo HQ');

    await user.click(screen.getByRole('button', { name: 'Присоединиться' }));

    expect(await screen.findByText('Не удалось принять приглашение')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Присоединиться' })).toBeEnabled();
  });

  it('offers a retry on a transient load error instead of a dead-link notice', async () => {
    const user = userEvent.setup();
    let gets = 0;
    server.use(
      http.post('/api/invites/preview', () => {
        gets += 1;
        return gets === 1
          ? HttpResponse.json({ statusCode: 503 }, { status: 503 })
          : HttpResponse.json({
              workspaceName: 'Demo HQ',
              workspaceSlug: 'demo-hq',
              role: 'MEMBER',
            });
      }),
    );
    renderWithApi(<InviteAcceptance token="tok500" />, { locale: 'ru' });

    expect(await screen.findByText('Не удалось загрузить приглашение')).toBeInTheDocument();
    expect(screen.queryByText(/Ссылка недействительна/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Попробовать ещё раз' }));

    expect(await screen.findByText('Demo HQ')).toBeInTheDocument();
    expect(gets).toBe(2);
  });

  it.each([
    { status: 404, code: 'invite.not_found', title: 'Invitation not found' },
    { status: 410, code: 'invite.expired', title: 'The link has expired' },
    { status: 410, code: 'invite.revoked', title: 'The invitation has been revoked' },
  ])('shows $title for a preview with $code', async ({ status, code, title }) => {
    server.use(
      http.post('/api/invites/preview', () =>
        HttpResponse.json(
          { statusCode: status, code, message: 'Unavailable', error: 'Unavailable' },
          { status },
        ),
      ),
    );
    renderWithApi(<InviteAcceptance token="dead" />, { locale: 'en' });
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.getByText('Ask for a new invitation.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Join' })).not.toBeInTheDocument();
  });

  it('shows a link to the workspace for an existing member without navigating automatically', async () => {
    const user = userEvent.setup();
    server.use(
      http.post('/api/invites/preview', () =>
        HttpResponse.json({ workspaceName: 'Demo HQ', workspaceSlug: 'demo-hq', role: 'MEMBER' }),
      ),
      http.post('/api/invites/accept', () =>
        HttpResponse.json({ workspaceSlug: 'demo-hq', outcome: 'already_member' }),
      ),
    );
    renderWithApi(<InviteAcceptance token="member" />, { locale: 'ru' });
    await user.click(await screen.findByRole('button', { name: 'Присоединиться' }));
    expect(await screen.findByText('Вы уже участник этого пространства')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Открыть пространство' })).toHaveAttribute(
      'href',
      '/workspaces/demo-hq',
    );
    expect(push).not.toHaveBeenCalled();
  });
});

describe('InviteAcceptance in English', () => {
  it.each([
    { role: 'OWNER', en: 'Owner', ru: 'Владелец' },
    { role: 'ADMIN', en: 'Admin', ru: 'Админ' },
    { role: 'MEMBER', en: 'Member', ru: 'Участник' },
  ] as const)('names the $role role in both languages', async ({ role, en, ru }) => {
    server.use(
      http.post('/api/invites/preview', () =>
        HttpResponse.json({ workspaceName: 'Demo HQ', workspaceSlug: 'demo-hq', role }),
      ),
    );
    const { unmount } = renderWithApi(<InviteAcceptance token="role" />, { locale: 'en' });
    expect(await screen.findByText(`Your role: ${en}`)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'You’re invited to a workspace' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Join' })).toBeEnabled();
    unmount();

    renderWithApi(<InviteAcceptance token="role" />, { locale: 'ru' });
    expect(await screen.findByText(`Ваша роль: ${ru}`)).toBeInTheDocument();
  });

  it('offers a retry in English when the invite fails to load', async () => {
    server.use(
      http.post('/api/invites/preview', () =>
        HttpResponse.json({ statusCode: 503 }, { status: 503 }),
      ),
    );
    renderWithApi(<InviteAcceptance token="flaky" />, { locale: 'en' });
    expect(await screen.findByText('Couldn’t load the invitation')).toBeVisible();
    expect(screen.getByText('Check your connection and try again.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
  });
});

describe('InviteAcceptance keeps the token out of URLs (UL-477)', () => {
  const token = 'invite-token-0123456789abcdefghij';

  beforeEach(() => {
    push.mockClear();
    localStorage.clear();
    savePendingInvite(token);
  });

  it('sends the token only in request bodies and forgets it after the join', async () => {
    const user = userEvent.setup();
    const seen: { url: string; body: unknown }[] = [];
    const record = async (request: Request) => {
      seen.push({ url: request.url, body: await request.clone().json() });
    };
    server.use(
      http.post('/api/invites/preview', async ({ request }) => {
        await record(request);
        return HttpResponse.json({
          workspaceName: 'Demo HQ',
          workspaceSlug: 'demo-hq',
          role: 'MEMBER',
        });
      }),
      http.post('/api/invites/accept', async ({ request }) => {
        await record(request);
        return HttpResponse.json({ workspaceSlug: 'demo-hq', outcome: 'joined' });
      }),
    );
    renderWithApi(<InviteAcceptance token={token} />, { locale: 'en' });

    await user.click(await screen.findByRole('button', { name: 'Join' }));
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/workspaces/demo-hq');
    });
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const request of seen) {
      expect(request.url).not.toContain(token);
      expect(request.body).toEqual({ token });
    }
    await waitFor(() => {
      expect(readPendingInvite()).toBeUndefined();
    });
  });

  it('forgets a dead link but keeps the token through a transient failure', async () => {
    server.use(
      http.post('/api/invites/preview', () =>
        HttpResponse.json({ statusCode: 503 }, { status: 503 }),
      ),
    );
    const { unmount } = renderWithApi(<InviteAcceptance token={token} />, { locale: 'en' });
    await screen.findByRole('button', { name: 'Try again' });
    expect(readPendingInvite()).toBe(token);
    unmount();

    server.use(
      http.post('/api/invites/preview', () =>
        HttpResponse.json(
          { statusCode: 410, code: 'invite.expired', message: 'Gone' },
          { status: 410 },
        ),
      ),
    );
    renderWithApi(<InviteAcceptance token={token} />, { locale: 'en' });
    await screen.findByText('Ask for a new invitation.');
    await waitFor(() => {
      expect(readPendingInvite()).toBeUndefined();
    });
  });
});

import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { focusManager, onlineManager } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { CHANNEL_REMOVED_EVENT, DIRECT_MESSAGES_CHANGED_EVENT } from '@app/contracts';
import { subscribeToChannelAccess } from '@/entities/channel';
import {
  type AppSocket,
  ensureSessionHandlers,
  getMessagesListQueryKey,
  sessionStore,
} from '@/shared/api';
import { CHANNEL_MESSAGES_LIMIT, FEED_RECOVERY_INTERVAL_MS } from '../model/messages';
import { resetComposerDrafts } from '../model/composer-drafts';
import { uuidv7 } from '@/shared/lib';
import { renderWithApi } from '@/shared/lib/testing';
import { ChannelView } from './channel-view';

const replace = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));

// Counts every Markdown parse (one per rendered message row) so a test can prove that a
// composer-state change does not re-render confirmed feed rows (UL-193). The real renderer
// still runs, so assertions on rendered Markdown elsewhere in this file keep working.
const { markdownRenderLog } = vi.hoisted(() => ({ markdownRenderLog: [] as string[] }));
vi.mock('react-markdown', async (importOriginal) => {
  const original = await importOriginal<typeof import('react-markdown')>();
  const Original = original.default;
  function CountingMarkdown(props: Parameters<typeof Original>[0]) {
    markdownRenderLog.push(typeof props.children === 'string' ? props.children : '');
    return <Original {...props} />;
  }
  return { ...original, default: CountingMarkdown };
});

const SLUG = 'chan-view';
const KEY = 'WEB';
const CHANNEL_ID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
const PEER_ID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e60';

function postWorkspace(body: unknown): Promise<Response> {
  return fetch('http://api.example.invalid/api/workspaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function postProject(body: Record<string, unknown>): Promise<Response> {
  return fetch(`http://api.example.invalid/api/workspaces/${SLUG}/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function postChannel(body: Record<string, unknown>): Promise<{ id: string }> {
  const response = await fetch(
    `http://api.example.invalid/api/workspaces/${SLUG}/projects/${KEY}/channels`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) {
    throw new Error(`postChannel failed: ${String(response.status)} ${await response.text()}`);
  }
  return (await response.json()) as { id: string };
}

async function postMessage(channelId: string, body: string): Promise<void> {
  const response = await fetch(`http://api.example.invalid/api/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientMsgId: uuidv7(), body }),
  });
  if (!response.ok) {
    throw new Error(`postMessage failed: ${String(response.status)} ${await response.text()}`);
  }
}

const feedKey = (channelId: string) =>
  getMessagesListQueryKey(channelId, { limit: String(CHANNEL_MESSAGES_LIMIT) });

const view = (channelId = CHANNEL_ID) => <ChannelView workspaceSlug={SLUG} channelId={channelId} />;

describe('ChannelView', () => {
  beforeEach(async () => {
    replace.mockClear();
    // The leave redirect checks that the browser is still on the channel that was left.
    window.history.replaceState(null, '', `/workspaces/${SLUG}/channels/${CHANNEL_ID}`);
    sessionStore.setState({ accessToken: undefined });
    resetComposerDrafts();
    await postWorkspace({ name: 'Alpha Team', slug: SLUG });
    await postProject({ name: 'Web Project', key: KEY });
  });

  it('shows a skeleton while the channel loads', () => {
    server.use(
      http.get(`*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return HttpResponse.json({
          id: CHANNEL_ID,
          name: 'general',
          description: '',
          type: 'PUBLIC',
          archivedAt: null,
          canManageChannel: false,
        });
      }),
    );
    renderWithApi(view());
    expect(screen.getByRole('status', { name: 'Loading the channel' })).toBeInTheDocument();
  });

  it.each([
    [true, 'the composer'],
    [false, 'a read-only notice instead of the composer'],
  ])('titles a DM by the other participant (active %s) and shows %s', async (active) => {
    server.use(
      http.get(`*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`, () =>
        HttpResponse.json({
          id: CHANNEL_ID,
          name: '',
          description: '',
          type: 'DM',
          archivedAt: null,
          canManageChannel: false,
          directMessagePeer: { userId: uuidv7(), name: 'Мария', active },
        }),
      ),
    );
    renderWithApi(view());

    expect(await screen.findByRole('heading', { level: 1, name: 'Мария' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /members|settings/i })).not.toBeInTheDocument();
    const composer = screen.queryByRole('textbox');
    const notice = screen.queryByText(/no longer active in this workspace/);
    if (active) {
      expect(composer).toBeInTheDocument();
      expect(notice).not.toBeInTheDocument();
    } else {
      expect(composer).not.toBeInTheDocument();
      expect(notice).toHaveAttribute('role', 'status');
    }
  });

  it('swaps the composer and the read-only notice live when the DM peer leaves and comes back', async () => {
    let active = true;
    let detailReads = 0;
    server.use(
      http.get(`*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`, () => {
        detailReads += 1;
        return HttpResponse.json({
          id: CHANNEL_ID,
          name: '',
          description: '',
          type: 'DM',
          archivedAt: null,
          canManageChannel: false,
          directMessagePeer: { userId: PEER_ID, name: 'Мария', active },
        });
      }),
    );
    const listeners = new Map<string, (payload?: unknown) => void>();
    const socket = {
      on: (event: string, listener: (payload?: unknown) => void) => listeners.set(event, listener),
      off: (event: string) => listeners.delete(event),
    } as unknown as Pick<AppSocket, 'on' | 'off'>;
    const { queryClient } = renderWithApi(view());
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);
    const changed = () => {
      act(() => {
        listeners.get(DIRECT_MESSAGES_CHANGED_EVENT)?.({
          workspaceSlug: SLUG,
          channelId: CHANNEL_ID,
        });
      });
    };
    const notice = () => screen.queryByText(/no longer active in this workspace/);

    expect(await screen.findByRole('textbox')).toBeInTheDocument();
    expect(notice()).not.toBeInTheDocument();
    expect(detailReads).toBe(1);

    // The peer was removed from the workspace: the server announces the DM after the commit.
    active = false;
    changed();
    await waitFor(() => {
      expect(notice()).toHaveAttribute('role', 'status');
    });
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

    // They joined back.
    active = true;
    changed();
    expect(await screen.findByRole('textbox')).toBeInTheDocument();
    expect(notice()).not.toBeInTheDocument();
    expect(detailReads).toBe(3);
    unsubscribe();
  });

  it('loads the private channel roster when the members dialog opens', async () => {
    const channel = await postChannel({ name: 'релизы', type: 'PRIVATE' });
    const readRoster = vi.fn(() =>
      HttpResponse.json({
        canInvite: false,
        inviteCandidates: [],
        members: [{ userId: uuidv7(), name: 'Анна', role: 'ADMIN', canRemove: false }],
      }),
    );
    server.use(http.get(`*/api/workspaces/${SLUG}/channels/${channel.id}/members`, readRoster));
    const user = userEvent.setup();
    renderWithApi(view(channel.id), { locale: 'ru' });

    const members = await screen.findByRole('button', { name: 'Участники' });
    expect(readRoster).not.toHaveBeenCalled();
    await user.click(members);

    const dialog = screen.getByRole('dialog', { name: 'Участники канала' });
    expect(await within(dialog).findByText('Анна')).toBeInTheDocument();
    expect(within(dialog).getByText('Админ канала')).toBeInTheDocument();
  });

  it('removes a channel member and refreshes the roster from the API', async () => {
    const channel = await postChannel({ name: 'план релиза', type: 'PRIVATE' });
    const admin = { userId: uuidv7(), name: 'Анна', role: 'ADMIN', canRemove: false };
    const member = { userId: uuidv7(), name: 'Борис', role: 'MEMBER', canRemove: true };
    const rosterUrl = `*/api/workspaces/${SLUG}/channels/${channel.id}/members`;
    let members = [admin, member];
    const remove = vi.fn(() => {
      members = [admin];
      return new HttpResponse(null, { status: 204 });
    });
    server.use(
      http.get(rosterUrl, () =>
        HttpResponse.json({ canInvite: true, inviteCandidates: [], members }),
      ),
      http.delete(`${rosterUrl}/${member.userId}`, remove),
    );

    const user = userEvent.setup();
    renderWithApi(view(channel.id), { locale: 'ru' });
    await user.click(await screen.findByRole('button', { name: 'Участники' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Участники канала' }));
    const removeButton = await dialog.findByRole('button', { name: 'Удалить Борис' });
    expect(dialog.queryByRole('button', { name: 'Удалить Анна' })).not.toBeInTheDocument();
    await user.click(removeButton);
    expect(dialog.getByText('Удалить Борис из канала?')).toBeInTheDocument();
    expect(remove).not.toHaveBeenCalled();
    await user.click(dialog.getByRole('button', { name: 'Удалить' }));

    await waitFor(() => {
      expect(dialog.queryByText('Борис')).not.toBeInTheDocument();
    });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(dialog.getByText('Анна')).toBeInTheDocument();
  });

  it('creates and revokes an invitation for the selected project member', async () => {
    const channel = await postChannel({ name: 'закрытое обсуждение', type: 'PRIVATE' });
    const recipientId = uuidv7();
    const inviteId = uuidv7();
    const channelUrl = `*/api/workspaces/${SLUG}/channels/${channel.id}`;
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    let invitationCreated = false;
    const readInvites = vi.fn(() =>
      HttpResponse.json(
        invitationCreated ? [{ id: inviteId, recipientId, recipientName: 'Борис', expiresAt }] : [],
      ),
    );
    const createInvite = vi.fn(async ({ request }: { request: Request }) => {
      const body: unknown = await request.json();
      expect(body).toEqual({ recipientId });
      invitationCreated = true;
      return HttpResponse.json({ id: inviteId, recipientId, expiresAt }, { status: 201 });
    });
    const revokeInvite = vi.fn(() => {
      invitationCreated = false;
      return new HttpResponse(null, { status: 204 });
    });
    server.use(
      http.get(`${channelUrl}/members`, () =>
        HttpResponse.json({
          canInvite: true,
          inviteCandidates: [{ userId: recipientId, name: 'Борис' }],
          members: [],
        }),
      ),
      http.get(`${channelUrl}/invites`, readInvites),
      http.post(`${channelUrl}/invites`, createInvite),
      http.delete(`${channelUrl}/invites/${inviteId}`, revokeInvite),
    );

    const user = userEvent.setup();
    renderWithApi(view(channel.id), { locale: 'ru' });
    const members = await screen.findByRole('button', { name: 'Участники' });
    expect(readInvites).not.toHaveBeenCalled();
    await user.click(members);
    const dialog = within(screen.getByRole('dialog', { name: 'Участники канала' }));
    const pending = within(await dialog.findByRole('region', { name: 'Ожидающие приглашения' }));
    expect(await pending.findByText('Ожидающих приглашений нет.')).toBeInTheDocument();
    const inviteButton = await dialog.findByRole('button', { name: 'Пригласить' });
    expect(inviteButton).toBeDisabled();
    await user.selectOptions(dialog.getByLabelText('Кого пригласить'), recipientId);
    await user.click(inviteButton);

    expect(await dialog.findByText(/Приглашение создано/)).toBeInTheDocument();
    expect(dialog.getByLabelText('Ссылка на приглашение')).toHaveValue(
      new URL(`/channel-invite/${SLUG}/${channel.id}/${inviteId}`, window.location.origin).href,
    );
    expect(createInvite).toHaveBeenCalledTimes(1);
    expect(await pending.findByText('Борис')).toBeInTheDocument();
    expect(pending.getByText(/^Истекает /)).toHaveAttribute('datetime', expiresAt);
    expect(dialog.queryByText('Участник', { exact: true })).not.toBeInTheDocument();

    await user.click(pending.getByRole('button', { name: 'Отозвать приглашение для Борис' }));
    expect(pending.getByText(/Ссылка перестанет действовать/)).toBeInTheDocument();
    expect(revokeInvite).not.toHaveBeenCalled();
    await user.click(pending.getByRole('button', { name: 'Отмена' }));
    expect(pending.getByText('Борис')).toBeInTheDocument();
    expect(revokeInvite).not.toHaveBeenCalled();
    await user.click(pending.getByRole('button', { name: 'Отозвать приглашение для Борис' }));
    await user.click(pending.getByRole('button', { name: 'Отозвать' }));

    expect(await pending.findByText('Ожидающих приглашений нет.')).toBeInTheDocument();
    expect(dialog.queryByLabelText('Ссылка на приглашение')).not.toBeInTheDocument();
    expect(revokeInvite).toHaveBeenCalledTimes(1);
  });

  it('refreshes pending invitations on reopen and refuses a link revoked in another tab', async () => {
    const channel = await postChannel({ name: 'reopen invitations', type: 'PRIVATE' });
    const url = `http://api.example.invalid/api/workspaces/${SLUG}/channels/${channel.id}`;
    const roster = (await (await fetch(`${url}/members`)).json()) as {
      inviteCandidates: { userId: string; name: string }[];
    };
    const recipient = roster.inviteCandidates[0]!;
    const created = await fetch(`${url}/invites`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ recipientId: recipient.userId }),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    const user = userEvent.setup();
    renderWithApi(view(channel.id), { locale: 'ru' });
    const members = await screen.findByRole('button', { name: 'Участники' });
    await user.click(members);
    const pending = async () =>
      within(await screen.findByRole('region', { name: 'Ожидающие приглашения' }));
    expect(await (await pending()).findByText(recipient.name)).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Simulate another tab updating the shared mock invitation storage.
    localStorage.setItem('api-mocks.channel-invites', '[]');
    expect((await fetch(`${url}/invites/${id}/accept`, { method: 'POST' })).status).toBe(404);
    await user.click(members);
    expect(await (await pending()).findByText('Ожидающих приглашений нет.')).toBeInTheDocument();
  });

  it('drops an invitation that is already gone without reporting a failure', async () => {
    const channel = await postChannel({ name: 'gone invitation', type: 'PRIVATE' });
    const inviteId = uuidv7();
    const channelUrl = `*/api/workspaces/${SLUG}/channels/${channel.id}`;
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    let pending = [{ id: inviteId, recipientId: uuidv7(), recipientName: 'Борис', expiresAt }];
    server.use(
      http.get(`${channelUrl}/invites`, () => HttpResponse.json(pending)),
      http.delete(`${channelUrl}/invites/${inviteId}`, () => {
        pending = [];
        return HttpResponse.json(
          { statusCode: 404, code: 'invite.not_found', message: 'Invite not found' },
          { status: 404 },
        );
      }),
    );

    const user = userEvent.setup();
    renderWithApi(view(channel.id), { locale: 'ru' });
    await user.click(await screen.findByRole('button', { name: 'Участники' }));
    const list = within(await screen.findByRole('region', { name: 'Ожидающие приглашения' }));
    await user.click(await list.findByRole('button', { name: 'Отозвать приглашение для Борис' }));
    await user.click(list.getByRole('button', { name: 'Отозвать' }));

    expect(await list.findByText('Ожидающих приглашений нет.')).toBeInTheDocument();
    expect(list.queryByText('Не удалось отозвать приглашение')).not.toBeInTheDocument();
  });

  it('reads the roster again after an invitation and keeps the link on screen', async () => {
    const channel = await postChannel({ name: 'invite refetch', type: 'PRIVATE' });
    const recipient = { userId: uuidv7(), name: 'Boris' };
    const inviteId = uuidv7();
    const channelUrl = `*/api/workspaces/${SLUG}/channels/${channel.id}`;
    let candidates = [recipient];
    const readRoster = vi.fn(() =>
      HttpResponse.json({ canInvite: true, inviteCandidates: candidates, members: [] }),
    );
    server.use(
      http.get(`${channelUrl}/members`, readRoster),
      http.post(`${channelUrl}/invites`, () => {
        // Meanwhile the last candidate joined through an earlier invitation.
        candidates = [];
        return HttpResponse.json(
          { id: inviteId, recipientId: recipient.userId, expiresAt: new Date().toISOString() },
          { status: 201 },
        );
      }),
    );

    const user = userEvent.setup();
    renderWithApi(view(channel.id));
    await user.click(await screen.findByRole('button', { name: 'Members' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Channel members' }));
    await user.selectOptions(await dialog.findByLabelText('Invite someone'), recipient.userId);
    await user.click(dialog.getByRole('button', { name: 'Invite' }));

    expect(
      await dialog.findByText('Everyone in the project is already in this channel.'),
    ).toBeInTheDocument();
    expect(readRoster).toHaveBeenCalledTimes(2);
    expect(dialog.getByLabelText('Invitation link')).toHaveValue(
      new URL(`/channel-invite/${SLUG}/${channel.id}/${inviteId}`, window.location.origin).href,
    );
  });

  it('explains a refused invitation by its code and reloads the stale roster', async () => {
    const channel = await postChannel({ name: 'invite refused', type: 'PRIVATE' });
    const recipient = { userId: uuidv7(), name: 'Boris' };
    const channelUrl = `*/api/workspaces/${SLUG}/channels/${channel.id}`;
    let candidates = [recipient];
    const readRoster = vi.fn(() =>
      HttpResponse.json({ canInvite: true, inviteCandidates: candidates, members: [] }),
    );
    server.use(
      http.get(`${channelUrl}/members`, readRoster),
      http.post(`${channelUrl}/invites`, () => {
        candidates = [];
        return HttpResponse.json(
          {
            statusCode: 409,
            code: 'channel.invite_already_member',
            message: 'User already belongs to the channel',
          },
          { status: 409 },
        );
      }),
    );

    const user = userEvent.setup();
    renderWithApi(view(channel.id));
    await user.click(await screen.findByRole('button', { name: 'Members' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Channel members' }));
    await user.selectOptions(await dialog.findByLabelText('Invite someone'), recipient.userId);
    await user.click(dialog.getByRole('button', { name: 'Invite' }));

    expect(
      await dialog.findByText('This person already belongs to the channel.'),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(readRoster).toHaveBeenCalledTimes(2);
    });
  });

  it('explains a failed removal by its code', async () => {
    const channel = await postChannel({ name: 'removal refused', type: 'PRIVATE' });
    const member = { userId: uuidv7(), name: 'Boris', role: 'MEMBER', canRemove: true };
    const rosterUrl = `*/api/workspaces/${SLUG}/channels/${channel.id}/members`;
    server.use(
      http.get(rosterUrl, () =>
        HttpResponse.json({ canInvite: false, inviteCandidates: [], members: [member] }),
      ),
      http.delete(`${rosterUrl}/${member.userId}`, () =>
        HttpResponse.json(
          {
            statusCode: 403,
            code: 'channel.member_remove_forbidden',
            message: 'Removing this channel member is forbidden',
          },
          { status: 403 },
        ),
      ),
    );

    const user = userEvent.setup();
    renderWithApi(view(channel.id));
    await user.click(await screen.findByRole('button', { name: 'Members' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Channel members' }));
    await user.click(await dialog.findByRole('button', { name: 'Remove Boris' }));
    await user.click(dialog.getByRole('button', { name: 'Remove' }));

    expect(
      await dialog.findByText('Only a channel admin can remove another member.'),
    ).toBeInTheDocument();
  });

  it('removes nobody when the removal is cancelled', async () => {
    const channel = await postChannel({ name: 'removal cancelled', type: 'PRIVATE' });
    const member = { userId: uuidv7(), name: 'Boris', role: 'MEMBER', canRemove: true };
    const rosterUrl = `*/api/workspaces/${SLUG}/channels/${channel.id}/members`;
    const remove = vi.fn(() => new HttpResponse(null, { status: 204 }));
    server.use(
      http.get(rosterUrl, () =>
        HttpResponse.json({ canInvite: false, inviteCandidates: [], members: [member] }),
      ),
      http.delete(`${rosterUrl}/${member.userId}`, remove),
    );

    const user = userEvent.setup();
    renderWithApi(view(channel.id));
    await user.click(await screen.findByRole('button', { name: 'Members' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Channel members' }));
    await user.click(await dialog.findByRole('button', { name: 'Remove Boris' }));
    expect(dialog.getByText('Remove Boris from the channel?')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));

    expect(await dialog.findByRole('button', { name: 'Remove Boris' })).toBeInTheDocument();
    expect(remove).not.toHaveBeenCalled();
  });

  it('updates channel roles from the members menu and shows the last-admin conflict', async () => {
    const channel = await postChannel({ name: 'releases', type: 'PRIVATE' });
    const rosterUrl = `*/api/workspaces/${SLUG}/channels/${channel.id}/members`;
    const adminId = uuidv7();
    const memberId = uuidv7();
    let memberRole: 'ADMIN' | 'MEMBER' = 'MEMBER';

    server.use(
      http.get(rosterUrl, () =>
        HttpResponse.json({
          canInvite: true,
          inviteCandidates: [],
          members: [
            { userId: adminId, name: 'Ada', role: 'ADMIN', canRemove: false },
            { userId: memberId, name: 'Maria', role: memberRole, canRemove: true },
          ],
        }),
      ),
      http.patch(`${rosterUrl}/${memberId}`, async ({ request }) => {
        const { role } = (await request.json()) as { role: 'ADMIN' | 'MEMBER' };
        memberRole = role;
        return new HttpResponse(null, { status: 204 });
      }),
      http.patch(`${rosterUrl}/${adminId}`, () =>
        HttpResponse.json(
          { statusCode: 409, code: 'channel.last_admin', message: 'Last channel admin' },
          { status: 409 },
        ),
      ),
    );

    const user = userEvent.setup();
    renderWithApi(view(channel.id));
    await user.click(await screen.findByRole('button', { name: 'Members' }));
    const roleButton = (name: string) =>
      screen.getByRole('button', { name: `Change role for ${name}` });

    await user.click(await screen.findByRole('button', { name: 'Change role for Maria' }));
    await user.click(screen.getByRole('menuitem', { name: 'Make channel admin' }));
    await waitFor(() => {
      expect(roleButton('Maria')).toHaveTextContent('Channel admin');
      expect(roleButton('Maria')).toBeEnabled();
    });

    await user.click(roleButton('Maria'));
    await user.click(screen.getByRole('menuitem', { name: 'Remove admin role' }));
    await waitFor(() => {
      expect(roleButton('Maria')).toHaveTextContent('Member');
      expect(roleButton('Ada')).toBeEnabled();
    });

    await user.click(roleButton('Ada'));
    await user.click(screen.getByRole('menuitem', { name: 'Remove admin role' }));
    expect(await screen.findByText('The last channel admin cannot be demoted')).toBeInTheDocument();
    expect(roleButton('Ada')).toHaveTextContent('Channel admin');
  });

  it('leaves a private channel only after confirmation', async () => {
    const channelUrl = `*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`;
    let releaseResponse = () => {};
    const responseHeld = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    const leave = vi.fn(async () => {
      await responseHeld;
      return new HttpResponse(null, { status: 204 });
    });
    server.use(
      http.get(channelUrl, () =>
        leave.mock.calls.length
          ? new HttpResponse(null, { status: 404 })
          : HttpResponse.json({
              id: CHANNEL_ID,
              name: 'Private discussion',
              description: '',
              type: 'PRIVATE',
              archivedAt: null,
              canManageChannel: false,
            }),
      ),
      http.post(`${channelUrl}/leave`, leave),
    );

    const user = userEvent.setup();
    renderWithApi(view());
    const button = await screen.findByRole('button', { name: 'Leave channel' });
    const title = 'Are you sure you want to leave this channel?';

    await user.click(button);
    const dialog = within(screen.getByRole('dialog', { name: title }));
    expect(leave).not.toHaveBeenCalled();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: title })).not.toBeInTheDocument();
    expect(leave).not.toHaveBeenCalled();

    await user.click(button);
    const confirming = within(screen.getByRole('dialog', { name: title }));
    try {
      await user.click(confirming.getByRole('button', { name: 'Leave' }));
      expect(await confirming.findByRole('button', { name: 'Leaving…' })).toBeDisabled();
      expect(confirming.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    } finally {
      releaseResponse();
    }
    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith(`/workspaces/${SLUG}`);
    });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(leave).toHaveBeenCalledTimes(1);
  });

  it('still goes to the workspace when channel:removed unmounts the page before the leave answers', async () => {
    const channelUrl = `*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`;
    let releaseResponse = () => {};
    const responseHeld = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    let removed = false;
    server.use(
      http.get(channelUrl, () =>
        removed
          ? new HttpResponse(null, { status: 404 })
          : HttpResponse.json({
              id: CHANNEL_ID,
              name: 'Private discussion',
              description: '',
              type: 'PRIVATE',
              archivedAt: null,
              canManageChannel: false,
            }),
      ),
      http.post(`${channelUrl}/leave`, async () => {
        removed = true;
        await responseHeld;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const listeners = new Map<string, (payload?: unknown) => void>();
    const socket = {
      on: (event: string, listener: (payload?: unknown) => void) => listeners.set(event, listener),
      off: (event: string) => listeners.delete(event),
    } as unknown as Pick<AppSocket, 'on' | 'off'>;

    const user = userEvent.setup();
    const { queryClient } = renderWithApi(view());
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);
    try {
      await user.click(await screen.findByRole('button', { name: 'Leave channel' }));
      const dialog = within(
        screen.getByRole('dialog', { name: 'Are you sure you want to leave this channel?' }),
      );
      await user.click(dialog.getByRole('button', { name: 'Leave' }));
      await waitFor(() => {
        expect(removed).toBe(true);
      });

      // The server committed and its event beat the POST answer: the page drops the dialog.
      listeners.get(CHANNEL_REMOVED_EVENT)?.({ channelIds: [CHANNEL_ID] });
      expect(
        await screen.findByRole('heading', { name: 'Channel not found or no access' }),
      ).toBeInTheDocument();
      expect(replace).not.toHaveBeenCalled();
    } finally {
      releaseResponse();
      unsubscribe();
    }
    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith(`/workspaces/${SLUG}`);
    });
  });

  it('does not redirect a user who navigated away while the leave was in flight', async () => {
    const channelUrl = `*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`;
    let releaseResponse = () => {};
    const responseHeld = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    const leave = vi.fn(async () => {
      await responseHeld;
      return new HttpResponse(null, { status: 204 });
    });
    server.use(
      http.get(channelUrl, () =>
        leave.mock.calls.length
          ? new HttpResponse(null, { status: 404 })
          : HttpResponse.json({
              id: CHANNEL_ID,
              name: 'Private discussion',
              description: '',
              type: 'PRIVATE',
              archivedAt: null,
              canManageChannel: false,
            }),
      ),
      http.post(`${channelUrl}/leave`, leave),
    );

    const user = userEvent.setup();
    renderWithApi(view());
    await user.click(await screen.findByRole('button', { name: 'Leave channel' }));
    const dialog = within(
      screen.getByRole('dialog', { name: 'Are you sure you want to leave this channel?' }),
    );
    try {
      await user.click(dialog.getByRole('button', { name: 'Leave' }));
      await waitFor(() => {
        expect(leave).toHaveBeenCalledTimes(1);
      });
      // The user opened another page of the workspace before the answer came.
      window.history.pushState(null, '', `/workspaces/${SLUG}/members`);
    } finally {
      releaseResponse();
    }

    expect(
      await screen.findByRole('heading', { name: 'Channel not found or no access' }),
    ).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });

  it('treats a 404 on leave as already left, without a failure alert', async () => {
    const channelUrl = `*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`;
    server.use(
      http.get(channelUrl, () =>
        HttpResponse.json({
          id: CHANNEL_ID,
          name: 'Private discussion',
          description: '',
          type: 'PRIVATE',
          archivedAt: null,
          canManageChannel: false,
        }),
      ),
      http.post(`${channelUrl}/leave`, () =>
        HttpResponse.json(
          { statusCode: 404, code: 'channel.not_found', message: 'Channel not found' },
          { status: 404 },
        ),
      ),
    );

    const user = userEvent.setup();
    renderWithApi(view());
    await user.click(await screen.findByRole('button', { name: 'Leave channel' }));
    const dialog = within(
      screen.getByRole('dialog', { name: 'Are you sure you want to leave this channel?' }),
    );
    await user.click(dialog.getByRole('button', { name: 'Leave' }));

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith(`/workspaces/${SLUG}`);
    });
    expect(screen.queryByText('Couldn’t leave the channel. Try again.')).not.toBeInTheDocument();
  });

  it('reports a failed leave and stays on the channel', async () => {
    const channelUrl = `*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`;
    server.use(
      http.get(channelUrl, () =>
        HttpResponse.json({
          id: CHANNEL_ID,
          name: 'Private discussion',
          description: '',
          type: 'PRIVATE',
          archivedAt: null,
          canManageChannel: false,
        }),
      ),
      http.post(`${channelUrl}/leave`, () => new HttpResponse(null, { status: 500 })),
    );

    const user = userEvent.setup();
    renderWithApi(view());
    await user.click(await screen.findByRole('button', { name: 'Leave channel' }));
    const dialog = within(
      screen.getByRole('dialog', { name: 'Are you sure you want to leave this channel?' }),
    );
    await user.click(dialog.getByRole('button', { name: 'Leave' }));

    expect(await dialog.findByText('Couldn’t leave the channel. Try again.')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
    // The modal hides the page from the accessibility tree; the channel heading is still rendered.
    expect(
      screen.getByRole('heading', { name: 'Private discussion', hidden: true }),
    ).toBeInTheDocument();
  });

  it('shows the channel name, workspace caption and description', async () => {
    const channel = await postChannel({ name: 'general', description: 'Team discussions' });
    renderWithApi(view(channel.id));

    expect(await screen.findByRole('heading', { name: 'general' })).toBeInTheDocument();
    expect(screen.getByText('In workspace Alpha Team')).toBeInTheDocument();
    expect(screen.getByText('Team discussions')).toBeInTheDocument();
    expect(await screen.findByText('No messages in this channel yet')).toBeInTheDocument();
  });

  it('shows stored messages with author, time and text', async () => {
    const channel = await postChannel({ name: 'history' });
    await postMessage(channel.id, 'Hello from history');
    renderWithApi(view(channel.id));

    const text = await screen.findByText('Hello from history');
    const item = text.closest('li');
    expect(item).toHaveTextContent('Ada');
    expect(item?.querySelector('time')).not.toBeNull();
    expect(screen.queryByText('No messages in this channel yet')).not.toBeInTheDocument();
  });

  it('sends a message and shows it again after a full remount', async () => {
    const channel = await postChannel({ name: 'sending' });
    const user = userEvent.setup();
    const first = renderWithApi(view(channel.id));

    const input = await screen.findByLabelText('Message');
    await user.type(input, 'First message');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('First message')).toBeInTheDocument();
    expect(input).toHaveValue('');

    first.unmount();
    renderWithApi(view(channel.id));
    expect(await screen.findByText('First message')).toBeInTheDocument();
  });

  it('renders sent Markdown formatting in the feed', async () => {
    const channel = await postChannel({ name: 'markdown' });
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    const input = await screen.findByLabelText('Message');
    await user.type(input, '**bold** and `code`');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    const list = await screen.findByRole('list', { name: 'Channel messages' });
    expect(within(list).getByText('bold').tagName).toBe('STRONG');
    expect(within(list).getByText('code').tagName).toBe('CODE');
  });

  it('shows a message whose live event was lost, on the next focus and on the recovery interval', async () => {
    const channel = await postChannel({ name: 'lost-event' });
    await postMessage(channel.id, 'Seen live');
    const { queryClient } = renderWithApi(view(channel.id));
    expect(await screen.findByText('Seen live')).toBeInTheDocument();

    // A message whose `message:new` never arrives (dropped during a Redis outage), and no later
    // message or reconnect to reveal the gap. The cached page is still fresh.
    await postMessage(channel.id, 'Lost on the wire');
    expect(queryClient.getQueryState(feedKey(channel.id))?.isInvalidated).toBe(false);

    // Coming back to the tab reads the page again, fresh cache or not.
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    expect(await screen.findByText('Lost on the wire')).toBeInTheDocument();
    focusManager.setFocused(undefined);

    // Without any focus change, the interval does it too.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await postMessage(channel.id, 'Lost again');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(FEED_RECOVERY_INTERVAL_MS);
      });
      expect(await screen.findByText('Lost again')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a message sent while the channel was closed when it is reopened within staleTime', async () => {
    const channel = await postChannel({ name: 'away' });
    await postMessage(channel.id, 'Before leaving');
    const first = renderWithApi(view(channel.id));
    expect(await screen.findByText('Before leaving')).toBeInTheDocument();
    // Leave the channel: its feed stops listening, so a live event for it would be ignored.
    first.unmount();

    // Somebody posts meanwhile. The cached page is still fresh (staleTime 30 s).
    await postMessage(channel.id, 'Sent while away');
    expect(first.queryClient.getQueryState(feedKey(channel.id))?.isInvalidated).toBe(false);

    renderWithApi(view(channel.id), { queryClient: first.queryClient });
    expect(await screen.findByText('Sent while away')).toBeInTheDocument();
    expect(screen.getByText('Before leaving')).toBeInTheDocument();
  });

  it('shows a failed row with retry after a 5xx error', async () => {
    const channel = await postChannel({ name: 'send-failure' });
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    const input = await screen.findByLabelText('Message');
    await user.type(input, 'Did not send');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    const list = await screen.findByRole('list', { name: 'Channel messages' });
    await waitFor(async () => {
      const row = await within(list).findByText('Did not send');
      const article = row.closest('article');
      expect(article).not.toBeNull();
      expect(article).toHaveTextContent(/Not sent/);
      expect(within(article!).getByRole('alert')).toBeInTheDocument();
      expect(within(article!).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });
    // The composer clears at once for the optimistic row.
    expect(input).toHaveValue('');
  });

  it('retries a failed row with the same clientMsgId, then starts a new key for a new message', async () => {
    const channel = await postChannel({ name: 'retry' });
    const keys: string[] = [];
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
        const body = (await request.json()) as { clientMsgId: string; body: string };
        keys.push(body.clientMsgId);
        // The first attempt is lost on the network; the retry answers with the stored message.
        if (keys.length === 1)
          return HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 });
        return HttpResponse.json(
          {
            id: uuidv7(),
            seq: '1',
            channelId: channel.id,
            authorId: uuidv7(),
            clientMsgId: body.clientMsgId,
            body: body.body,
            createdAt: new Date().toISOString(),
          },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    const input = await screen.findByLabelText('Message');
    await user.type(input, 'Once');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    const list = await screen.findByRole('list', { name: 'Channel messages' });
    let row = await within(list).findByText('Once');
    await waitFor(() => {
      expect(row.closest('article')).toHaveTextContent(/Not sent/);
    });
    await user.click(within(row.closest('article')!).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      row = within(list).getByText('Once');
      expect(row.closest('article')).not.toHaveTextContent(/Not sent/);
    });

    await user.type(input, 'Twice');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await within(list).findByText('Twice')).toBeInTheDocument();

    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('dismisses a failed row and removes it from the feed', async () => {
    const channel = await postChannel({ name: 'dismiss' });
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    const input = await screen.findByLabelText('Message');
    await user.type(input, 'Gone');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    const list = await screen.findByRole('list', { name: 'Channel messages' });
    await waitFor(async () => {
      const row = await within(list).findByText('Gone');
      expect(row.closest('article')).toHaveTextContent(/Not sent/);
    });

    const row = await within(list).findByText('Gone');
    await user.click(within(row.closest('article')!).getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      expect(within(list).queryByText('Gone')).not.toBeInTheDocument();
    });
  });

  it('cancels a pending row and removes it from the feed', async () => {
    const channel = await postChannel({ name: 'cancel' });
    let releasePost = () => {};
    const postHeld = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, async () => {
        await postHeld;
        return HttpResponse.json({ statusCode: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    const input = await screen.findByLabelText('Message');
    await user.type(input, 'Cancel me');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    const list = await screen.findByRole('list', { name: 'Channel messages' });
    const row = await within(list).findByText('Cancel me');
    await waitFor(() => {
      expect(row.closest('article')).toHaveTextContent(/Sending/);
    });

    const cancelButton = within(row.closest('article')!).getByRole('button', { name: 'Cancel' });
    act(() => {
      fireEvent.click(cancelButton);
    });

    // The row and the composer loading state must disappear in the same synchronous update.
    expect(within(list).queryByText('Cancel me')).not.toBeInTheDocument();
    const sendButton = screen.getByRole('button', { name: 'Send' });
    expect(sendButton).toBeInTheDocument();
    expect(sendButton).not.toHaveAttribute('data-loading');
    releasePost();
  });

  it('cancelling a pending send does not re-render confirmed messages', async () => {
    const channel = await postChannel({ name: 'cancel-rerender' });
    await postMessage(channel.id, 'first confirmed');
    await postMessage(channel.id, 'second confirmed');
    await postMessage(channel.id, 'third confirmed');
    let releasePost = () => {};
    const postHeld = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, async () => {
        await postHeld;
        return HttpResponse.json({ statusCode: 201 });
      }),
    );
    try {
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const list = await screen.findByRole('list', { name: 'Channel messages' });
      await within(list).findByText('third confirmed');
      const input = screen.getByLabelText('Message');
      await user.type(input, 'Cancel me');
      await user.click(screen.getByRole('button', { name: 'Send' }));
      const row = await within(list).findByText('Cancel me');
      await waitFor(() => {
        expect(row.closest('article')).toHaveTextContent(/Sending/);
      });

      markdownRenderLog.length = 0;
      await user.click(within(row.closest('article')!).getByRole('button', { name: 'Cancel' }));

      await waitFor(() => {
        expect(within(list).queryByText('Cancel me')).not.toBeInTheDocument();
      });
      // React commits the cancel together with the feed update, so every confirmed row that
      // re-rendered here would delay the composer's visual clear by its Markdown parse (UL-193:
      // ~1 s of "sending" on a slow machine with a full feed). Memoized rows must skip the pass.
      expect(markdownRenderLog).toEqual([]);
    } finally {
      releasePost();
    }
  });

  it('keeps the composer sending while another pending send remains after a cancel', async () => {
    const channel = await postChannel({ name: 'cancel-one-of-two' });
    let releasePost = () => {};
    const postHeld = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, async () => {
        await postHeld;
        return HttpResponse.json({ statusCode: 201 });
      }),
    );
    try {
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const input = await screen.findByLabelText('Message');
      await user.type(input, 'first pending');
      await user.click(screen.getByRole('button', { name: 'Send' }));
      const list = await screen.findByRole('list', { name: 'Channel messages' });
      await within(list).findByText('first pending');

      // The submit button is disabled while sending; Enter in the textarea still submits.
      await user.type(input, 'second pending');
      await user.keyboard('{Enter}');
      const secondRow = await within(list).findByText('second pending');
      await waitFor(() => {
        expect(secondRow.closest('article')).toHaveTextContent(/Sending/);
      });

      const firstRow = within(list).getByText('first pending');
      await user.click(
        within(firstRow.closest('article')!).getByRole('button', { name: 'Cancel' }),
      );

      // The cancelled row is gone, but the composer keeps sending: one pending send remains.
      await waitFor(() => {
        expect(within(list).queryByText('first pending')).not.toBeInTheDocument();
      });
      expect(screen.getByRole('button', { name: 'Sending…' })).toHaveAttribute('data-loading');
      expect(within(list).getByText('second pending').closest('article')).toHaveTextContent(
        /Sending/,
      );

      await user.click(
        within(secondRow.closest('article')!).getByRole('button', { name: 'Cancel' }),
      );
      await waitFor(() => {
        expect(within(list).queryByText('second pending')).not.toBeInTheDocument();
      });
      expect(screen.getByRole('button', { name: 'Send' })).not.toHaveAttribute('data-loading');
    } finally {
      releasePost();
    }
  });

  it('fails immediately when the browser reports it is offline', async () => {
    const channel = await postChannel({ name: 'offline' });
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    // A real browser also fires the `offline` event, so React Query's onlineManager goes
    // offline too; the send must fail fast rather than pause (UL-193).
    onlineManager.setOnline(false);
    Object.defineProperty(window.navigator, 'onLine', {
      value: false,
      configurable: true,
      writable: true,
    });
    try {
      const input = await screen.findByLabelText('Message');
      await user.type(input, 'No network');
      await user.click(screen.getByRole('button', { name: 'Send' }));

      const list = await screen.findByRole('list', { name: 'Channel messages' });
      await waitFor(async () => {
        const row = await within(list).findByText('No network');
        expect(row.closest('article')).toHaveTextContent(/Not sent/);
        expect(
          within(row.closest('article')!).getByRole('button', { name: 'Retry' }),
        ).toBeInTheDocument();
        expect(
          within(row.closest('article')!).getByRole('button', { name: 'Delete' }),
        ).toBeInTheDocument();
      });
    } finally {
      onlineManager.setOnline(true);
      Object.defineProperty(window.navigator, 'onLine', {
        value: true,
        configurable: true,
        writable: true,
      });
    }
  });

  it('shows a message sent while the first history load is still pending', async () => {
    const channel = await postChannel({ name: 'early-send' });
    let releaseFirstLoad = () => {};
    const firstLoadHeld = new Promise<void>((resolve) => {
      releaseFirstLoad = resolve;
    });
    let gets = 0;
    server.use(
      http.get(`*/api/channels/${channel.id}/messages`, async () => {
        gets += 1;
        if (gets > 1) return undefined;
        // The first load read the channel before the send committed: an empty page, answered late.
        await firstLoadHeld;
        return HttpResponse.json({ messages: [], hasMore: false });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    await user.type(await screen.findByLabelText('Message'), 'early');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Message')).toHaveValue('');
    });
    releaseFirstLoad();

    expect(await screen.findByText('early')).toBeInTheDocument();
  });

  it('scrolls to a sent message also when the fifty-row page is already full', async () => {
    const channel = await postChannel({ name: 'full-page' });
    for (let i = 1; i <= 50; i += 1) await postMessage(channel.id, `old ${String(i)}`);
    // jsdom lays nothing out: give lists a height so "scrolled to the end" is observable.
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    const list = await screen.findByRole('list', { name: 'Channel messages' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(50);
    // The sender had scrolled up to read: their own message still brings them to the end.
    list.scrollTop = 0;
    fireEvent.scroll(list);
    await user.type(screen.getByLabelText('Message'), 'newest');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await within(list).findByText('newest')).toBeInTheDocument();
    expect(within(list).getAllByRole('listitem')).toHaveLength(50);
    expect(list.scrollTop).toBe(1000);
    height.mockRestore();
  });

  /** jsdom lays nothing out: a 1000 px feed in a 300 px window. */
  function layOutFeed() {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
    const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
    return () => {
      height.mockRestore();
      client.mockRestore();
    };
  }

  it('follows a new message from someone else while the reader is at the end', async () => {
    const channel = await postChannel({ name: 'follow' });
    await postMessage(channel.id, 'first');
    const restore = layOutFeed();
    const { queryClient } = renderWithApi(view(channel.id));
    const list = await screen.findByRole('list', { name: 'Channel messages' });
    expect(list.scrollTop).toBe(1000);
    // At the end of a 1000 px feed in a 300 px window.
    list.scrollTop = 700;
    fireEvent.scroll(list);

    await postMessage(channel.id, 'from someone else');
    await queryClient.refetchQueries({ queryKey: feedKey(channel.id) });

    expect(await within(list).findByText('from someone else')).toBeInTheDocument();
    await waitFor(() => {
      expect(list.scrollTop).toBe(1000);
    });
    expect(screen.queryByRole('button', { name: 'New messages' })).not.toBeInTheDocument();
    restore();
  });

  it('keeps the place of a reader scrolled up and offers to jump to new messages', async () => {
    const channel = await postChannel({ name: 'reading-history' });
    await postMessage(channel.id, 'old');
    const restore = layOutFeed();
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(view(channel.id));
    const list = await screen.findByRole('list', { name: 'Channel messages' });
    list.scrollTop = 100;
    fireEvent.scroll(list);

    await postMessage(channel.id, 'arrived while reading');
    await queryClient.refetchQueries({ queryKey: feedKey(channel.id) });

    expect(await within(list).findByText('arrived while reading')).toBeInTheDocument();
    expect(list.scrollTop).toBe(100);
    await user.click(await screen.findByRole('button', { name: 'New messages' }));
    expect(list.scrollTop).toBe(1000);
    expect(screen.queryByRole('button', { name: 'New messages' })).not.toBeInTheDocument();
    restore();
  });

  it('hides the new messages button once the reader scrolls to the end', async () => {
    const channel = await postChannel({ name: 'scroll-down' });
    await postMessage(channel.id, 'old');
    const restore = layOutFeed();
    const { queryClient } = renderWithApi(view(channel.id));
    const list = await screen.findByRole('list', { name: 'Channel messages' });
    list.scrollTop = 0;
    fireEvent.scroll(list);
    await postMessage(channel.id, 'new');
    await queryClient.refetchQueries({ queryKey: feedKey(channel.id) });
    expect(await screen.findByRole('button', { name: 'New messages' })).toBeInTheDocument();

    list.scrollTop = 690;
    fireEvent.scroll(list);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'New messages' })).not.toBeInTheDocument();
    });
    restore();
  });

  it('lands on the newest message again after a failed refetch is retried', async () => {
    const channel = await postChannel({ name: 'after-error' });
    await postMessage(channel.id, 'kept');
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(view(channel.id));
    await screen.findByText('kept');

    // A background refetch fails: the error state replaces the list, the cached page stays.
    server.use(
      http.get(
        `*/api/channels/${channel.id}/messages`,
        () => HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
        { once: true },
      ),
    );
    await queryClient.refetchQueries();
    await user.click(await screen.findByRole('button', { name: 'Retry loading messages' }));

    const list = await screen.findByRole('list', { name: 'Channel messages' });
    await waitFor(() => {
      expect(list.scrollTop).toBe(1000);
    });
    height.mockRestore();
  });

  it('shows the api reason when sending is forbidden and offers no retry', async () => {
    const channel = await postChannel({ name: 'archive' });
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, () =>
        HttpResponse.json(
          {
            statusCode: 403,
            code: 'message.send_forbidden',
            message: 'Message sending forbidden',
            error: 'Forbidden',
          },
          { status: 403 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    await user.type(await screen.findByLabelText('Message'), 'hi');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    const list = await screen.findByRole('list', { name: 'Channel messages' });
    await waitFor(async () => {
      const row = await within(list).findByText('hi');
      const article = row.closest('article');
      expect(article).not.toBeNull();
      expect(article).toHaveTextContent('You cannot send messages to this channel.');
      expect(within(article!).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    });
  });

  it('shows a pending row while the POST is deferred', async () => {
    const channel = await postChannel({ name: 'pending' });
    let releasePost = () => {};
    const postHeld = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
        await postHeld;
        const body = (await request.json()) as { clientMsgId: string; body: string };
        return HttpResponse.json(
          {
            id: uuidv7(),
            seq: '1',
            channelId: channel.id,
            authorId: uuidv7(),
            clientMsgId: body.clientMsgId,
            body: body.body,
            createdAt: new Date().toISOString(),
          },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    const input = await screen.findByLabelText('Message');
    await user.type(input, 'wait');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    const list = await screen.findByRole('list', { name: 'Channel messages' });
    const row = await within(list).findByText('wait');
    expect(row.closest('article')).toHaveTextContent(/Sending/);
    releasePost();
    await waitFor(() => {
      expect(within(list).getByText('wait').closest('article')).not.toHaveTextContent(/Sending/);
    });
  });

  it('shows a 409 conflict without retry', async () => {
    const channel = await postChannel({ name: 'key-reused' });
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, () =>
        HttpResponse.json(
          {
            statusCode: 409,
            code: 'message.client_msg_id_reused',
            message: 'Reused',
          },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    await user.type(await screen.findByLabelText('Message'), 'dup');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    const list = await screen.findByRole('list', { name: 'Channel messages' });
    await waitFor(async () => {
      const row = await within(list).findByText('dup');
      const article = row.closest('article');
      expect(article).not.toBeNull();
      expect(article).toHaveTextContent(
        'This message key was already used in another channel. Change the text and send it again. (409)',
      );
      expect(within(article!).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    });
  });

  it('announces send status to screen readers', async () => {
    const channel = await postChannel({ name: 'announce' });
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    await user.type(await screen.findByLabelText('Message'), 'x');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    const status = screen.getByRole('status', { name: 'Send status' });
    await waitFor(() => {
      expect(status).toHaveTextContent('Message not sent');
    });
  });

  it('announces sending and then sent in the live region for a deferred POST', async () => {
    const channel = await postChannel({ name: 'announce-sent' });
    let releasePost = () => {};
    const postHeld = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
        await postHeld;
        const body = (await request.json()) as { clientMsgId: string; body: string };
        return HttpResponse.json(
          {
            id: uuidv7(),
            seq: '1',
            channelId: channel.id,
            authorId: uuidv7(),
            clientMsgId: body.clientMsgId,
            body: body.body,
            createdAt: new Date().toISOString(),
          },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    await user.type(await screen.findByLabelText('Message'), 'hi');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    const status = screen.getByRole('status', { name: 'Send status' });
    await waitFor(() => {
      expect(status).toHaveTextContent('Sending message');
    });

    releasePost();
    await waitFor(() => {
      expect(status).toHaveTextContent('Message sent.');
    });
  });

  it('disables the composer for an archived channel', async () => {
    const channel = await postChannel({ name: 'archived' });
    server.use(
      http.get(`*/api/workspaces/${SLUG}/channels/${channel.id}`, () =>
        HttpResponse.json({
          id: channel.id,
          name: 'archived',
          description: '',
          type: 'PUBLIC',
          archivedAt: '2026-11-30T12:00:00.000Z',
          canManageChannel: false,
        }),
      ),
    );
    renderWithApi(view(channel.id));

    expect(await screen.findByText('Archived')).toBeInTheDocument();
    expect(screen.getByLabelText('Message')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('speaks Russian in the feed and the composer', async () => {
    const channel = await postChannel({ name: 'russian' });
    renderWithApi(view(channel.id), { locale: 'ru' });

    expect(await screen.findByText('В канале пока нет сообщений')).toBeInTheDocument();
    expect(screen.getByText('В пространстве Alpha Team')).toBeInTheDocument();
    expect(screen.getByLabelText('Сообщение')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Отправить' })).toBeInTheDocument();
  });

  it('answers "not found or no access" for a channel the api does not know', async () => {
    renderWithApi(view());

    expect(
      await screen.findByRole('heading', { name: 'Channel not found or no access' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to the workspace' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}`,
    );
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('says "not found or no access" in Russian', async () => {
    renderWithApi(view(), { locale: 'ru' });

    expect(
      await screen.findByRole('heading', { name: 'Канал не найден или нет доступа' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'К пространству' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}`,
    );
    expect(screen.queryByRole('button', { name: 'Повторить' })).not.toBeInTheDocument();
  });

  it('shows a settings button for a channel manager', async () => {
    const channel = await postChannel({ name: 'managed' });
    server.use(
      http.get(`*/api/workspaces/${SLUG}/channels/${channel.id}`, () =>
        HttpResponse.json({
          id: channel.id,
          name: 'managed',
          description: '',
          type: 'PUBLIC',
          archivedAt: null,
          canManageChannel: true,
        }),
      ),
    );
    renderWithApi(view(channel.id));
    expect(await screen.findByRole('button', { name: 'Settings' })).toBeInTheDocument();
  });

  it('hides the settings button for a plain member', async () => {
    ensureSessionHandlers();
    sessionStore.setState({ accessToken: 'msw-member-token' });
    const channel = await postChannel({ name: 'member-only' });
    server.use(
      http.get(`*/api/workspaces/${SLUG}/channels/${channel.id}`, () =>
        HttpResponse.json({
          id: channel.id,
          name: 'member-only',
          description: '',
          type: 'PUBLIC',
          archivedAt: null,
          canManageChannel: false,
        }),
      ),
    );
    renderWithApi(view(channel.id));
    expect(await screen.findByRole('heading', { name: 'member-only' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Settings' })).not.toBeInTheDocument();
  });

  it('shows an archive badge for an archived channel', async () => {
    const channel = await postChannel({ name: 'old' });
    server.use(
      http.get(`*/api/workspaces/${SLUG}/channels/${channel.id}`, () =>
        HttpResponse.json({
          id: channel.id,
          name: 'old',
          description: '',
          type: 'PUBLIC',
          archivedAt: '2026-11-30T12:00:00.000Z',
          canManageChannel: false,
        }),
      ),
    );
    renderWithApi(view(channel.id));

    expect(await screen.findByText('Archived')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Settings' })).not.toBeInTheDocument();
  });

  it('offers a retry on a server error and shows the channel after it', async () => {
    // Channel names are unique per workspace; each test seeds its own.
    const channel = await postChannel({ name: 'retries' });
    server.use(
      http.get(`*/api/workspaces/${SLUG}/channels/${channel.id}`, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id), { locale: 'ru' });

    expect(
      await screen.findByRole('heading', { name: 'Не удалось загрузить канал' }),
    ).toBeInTheDocument();

    server.resetHandlers();
    await user.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByRole('heading', { name: 'retries' })).toBeInTheDocument();
  });
});

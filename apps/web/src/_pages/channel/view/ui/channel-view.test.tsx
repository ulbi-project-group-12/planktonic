import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { focusManager, type InfiniteData, onlineManager } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { VirtuosoMockContext } from 'react-virtuoso';
import { HttpResponse, http } from 'msw';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { createApiHandlers } from '@/shared/api-mocks';
import {
  CHANNEL_REMOVED_EVENT,
  CHANNEL_UPDATED_EVENT,
  DIRECT_MESSAGES_CHANGED_EVENT,
} from '@app/contracts';
import { subscribeToChannelAccess } from '@/entities/channel';
import { projectKeys } from '@/entities/project';
import {
  type AppSocket,
  closeOutboxStorage,
  createQueryClient,
  ensureSessionHandlers,
  readStoredSends,
  saveStoredSend,
  sessionStore,
} from '@/shared/api';
import {
  applyMessageNewEvent,
  catchUpChannelMessages,
  CHANNEL_MESSAGES_LIMIT,
  FEED_RECOVERY_INTERVAL_MS,
  messagesQueryKey,
} from '../model/messages';
import {
  addPendingChannelSend,
  resetComposerDrafts,
  setChannelDraft,
} from '../model/composer-drafts';
import { getNewMessagesStore } from '../model/new-messages';
import { uuidv7 } from '@/shared/lib';
import { renderWithApi } from '@/shared/lib/testing';
import { ChannelView } from './channel-view';

const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

// jsdom does not implement scrollIntoView (the DOM types claim it exists); the virtual feed's
// focus handler calls it when a row control (Retry/Cancel/Delete) receives focus.
(Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;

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
const CURRENT_USER_ID = '019a8f00-0000-7000-8000-000000000004';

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

const view = (channelId = CHANNEL_ID) => (
  <VirtuosoMockContext value={{ viewportHeight: 300, itemHeight: 60 }}>
    <ChannelView workspaceSlug={SLUG} channelId={channelId} />
  </VirtuosoMockContext>
);

/** Members, Leave channel and Settings are in the header's `⋯` menu (UL-1081). */
async function chooseInMenu(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
  menu = 'More channel actions',
) {
  await user.click(await screen.findByRole('button', { name: menu }));
  await user.click(screen.getByRole('menuitem', { name }));
}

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
    // A DM is fixed at creation (ADR-0002 §6): no leave, unlike a group.
    expect(screen.queryByRole('button', { name: /leave/i })).not.toBeInTheDocument();
    const composer = screen.queryByRole('combobox', { name: 'Message' });
    const notice = screen.queryByText(/no longer active in this workspace/);
    if (active) {
      expect(composer).toBeInTheDocument();
      expect(notice).not.toBeInTheDocument();
    } else {
      expect(composer).not.toBeInTheDocument();
      expect(notice).toHaveAttribute('role', 'status');
    }
  });

  it('titles a group by its other participants from the channel details alone', async () => {
    server.use(
      http.get(`*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`, () =>
        HttpResponse.json({
          id: CHANNEL_ID,
          name: '',
          description: '',
          type: 'GROUP',
          archivedAt: null,
          canManageChannel: false,
          groupParticipants: [
            { userId: uuidv7(), name: 'Мария', active: true },
            { userId: uuidv7(), name: 'Борис', active: true },
          ],
        }),
      ),
      // The sidebar's group list failing must not cost the header its names.
      http.get(`*/api/workspaces/${SLUG}/group-conversations`, () =>
        HttpResponse.json({ message: 'boom' }, { status: 500 }),
      ),
    );
    renderWithApi(view());

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Мария, Борис' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Message' })).toBeInTheDocument();
  });

  it('leaves a group conversation after confirmation and drops it from the group list', async () => {
    const created = await fetch(
      `http://api.example.invalid/api/workspaces/${SLUG}/group-conversations`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          userIds: ['019a8f00-0000-7000-8000-000000000201', '019a8f00-0000-7000-8000-000000000202'],
        }),
      },
    );
    expect(created.status).toBe(201);
    const { channelId } = (await created.json()) as { channelId: string };
    window.history.replaceState(null, '', `/workspaces/${SLUG}/channels/${channelId}`);

    const user = userEvent.setup();
    renderWithApi(view(channelId));
    await user.click(await screen.findByRole('button', { name: 'Leave group' }));
    const dialog = within(
      screen.getByRole('dialog', {
        name: 'Are you sure you want to leave this group conversation?',
      }),
    );
    await user.click(dialog.getByRole('button', { name: 'Leave' }));

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith(`/workspaces/${SLUG}`);
    });
    const groups = await fetch(
      `http://api.example.invalid/api/workspaces/${SLUG}/group-conversations`,
    );
    expect(await groups.json()).toEqual([]);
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

    expect(await screen.findByRole('combobox', { name: 'Message' })).toBeInTheDocument();
    expect(notice()).not.toBeInTheDocument();
    expect(detailReads).toBe(1);

    // The peer was removed from the workspace: the server announces the DM after the commit.
    active = false;
    changed();
    await waitFor(() => {
      expect(notice()).toHaveAttribute('role', 'status');
    });
    expect(screen.queryByRole('combobox', { name: 'Message' })).not.toBeInTheDocument();

    // They joined back.
    active = true;
    changed();
    expect(await screen.findByRole('combobox', { name: 'Message' })).toBeInTheDocument();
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

    const more = await screen.findByRole('button', { name: 'Ещё действия с каналом' });
    expect(readRoster).not.toHaveBeenCalled();
    await user.click(more);
    await user.click(screen.getByRole('menuitem', { name: 'Участники' }));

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
    await chooseInMenu(user, 'Участники', 'Ещё действия с каналом');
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
    const more = await screen.findByRole('button', { name: 'Ещё действия с каналом' });
    expect(readInvites).not.toHaveBeenCalled();
    await user.click(more);
    await user.click(screen.getByRole('menuitem', { name: 'Участники' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Участники канала' }));
    const pending = within(await dialog.findByRole('region', { name: 'Ожидающие приглашения' }));
    expect(await pending.findByText('Ожидающих приглашений нет.')).toBeInTheDocument();
    const inviteButton = await dialog.findByRole('button', { name: 'Пригласить' });
    expect(inviteButton).toBeDisabled();
    await user.click(dialog.getByRole('button', { name: 'Кого пригласить' }));
    await user.click(await screen.findByRole('option', { name: 'Борис' }));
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
    await chooseInMenu(user, 'Участники', 'Ещё действия с каналом');
    const pending = async () =>
      within(await screen.findByRole('region', { name: 'Ожидающие приглашения' }));
    expect(await (await pending()).findByText(recipient.name)).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Simulate another tab updating the shared mock invitation storage.
    localStorage.setItem('api-mocks.channel-invites', '[]');
    expect((await fetch(`${url}/invites/${id}/accept`, { method: 'POST' })).status).toBe(404);
    await chooseInMenu(user, 'Участники', 'Ещё действия с каналом');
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
    await chooseInMenu(user, 'Участники', 'Ещё действия с каналом');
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
    await chooseInMenu(user, 'Members');
    const dialog = within(screen.getByRole('dialog', { name: 'Channel members' }));
    await user.click(await dialog.findByRole('button', { name: 'Invite someone' }));
    await user.click(await screen.findByRole('option', { name: recipient.name }));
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
    await chooseInMenu(user, 'Members');
    const dialog = within(screen.getByRole('dialog', { name: 'Channel members' }));
    await user.click(await dialog.findByRole('button', { name: 'Invite someone' }));
    await user.click(await screen.findByRole('option', { name: recipient.name }));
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
    await chooseInMenu(user, 'Members');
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
    await chooseInMenu(user, 'Members');
    const dialog = within(screen.getByRole('dialog', { name: 'Channel members' }));
    await user.click(await dialog.findByRole('button', { name: 'Remove Boris' }));
    expect(dialog.getByText('Remove Boris from the channel?')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));

    expect(await dialog.findByRole('button', { name: 'Remove Boris' })).toBeInTheDocument();
    expect(remove).not.toHaveBeenCalled();
  });

  it('marks a blocked member, who can only be removed (UL-1106)', async () => {
    const channel = await postChannel({ name: 'blocked member', type: 'PRIVATE' });
    const active = { userId: uuidv7(), name: 'Anna', role: 'MEMBER', canRemove: true };
    const blocked = { ...active, userId: uuidv7(), name: 'Boris', blocked: true };
    const rosterUrl = `*/api/workspaces/${SLUG}/channels/${channel.id}/members`;
    let members = [active, blocked];
    server.use(
      http.get(rosterUrl, ({ request }) =>
        HttpResponse.json({
          canInvite: true,
          inviteCandidates: [],
          members:
            new URL(request.url).searchParams.get('includeBlocked') === 'true' ? members : [active],
        }),
      ),
      http.delete(`${rosterUrl}/${blocked.userId}`, () => {
        members = [active];
        return new HttpResponse(null, { status: 204 });
      }),
    );

    const user = userEvent.setup();
    renderWithApi(view(channel.id));
    await chooseInMenu(user, 'Members');
    const window = screen.getByRole('dialog', { name: 'Channel members' });
    const dialog = within(window);
    expect(await dialog.findAllByText('Blocked')).toHaveLength(1);
    expect(dialog.getByRole('button', { name: 'Change role for Anna' })).toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Change role for Boris' })).toBeNull();

    await user.click(dialog.getByRole('button', { name: 'Remove Anna' }));
    expect(dialog.getByText(/they will need a new invitation/)).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    await user.click(dialog.getByRole('button', { name: 'Remove Boris' }));
    expect(dialog.getByText(/once their account is unblocked/)).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Remove' }));

    await waitFor(() => {
      expect(dialog.queryByText('Boris')).toBeNull();
    });
    expect(dialog.getByText('Anna')).toBeInTheDocument();
    expect(window).toContainElement(document.activeElement as HTMLElement);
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
    await chooseInMenu(user, 'Members');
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
    const title = 'Are you sure you want to leave this channel?';

    await chooseInMenu(user, 'Leave channel');
    const dialog = within(screen.getByRole('dialog', { name: title }));
    expect(leave).not.toHaveBeenCalled();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: title })).not.toBeInTheDocument();
    expect(leave).not.toHaveBeenCalled();

    await chooseInMenu(user, 'Leave channel');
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
      await chooseInMenu(user, 'Leave channel');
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
    await chooseInMenu(user, 'Leave channel');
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
    await chooseInMenu(user, 'Leave channel');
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
    await chooseInMenu(user, 'Leave channel');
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
    // The caption and the description come from separate queries than the heading: wait for each
    // instead of reading synchronously right after it (flaked under a fully parallel check:all).
    expect(await screen.findByText('In workspace Alpha Team')).toBeInTheDocument();
    expect(await screen.findByText('Team discussions')).toBeInTheDocument();
    expect(await screen.findByText('No messages in this channel yet')).toBeInTheDocument();
  });

  it('shows stored messages with author, time and text', async () => {
    const channel = await postChannel({ name: 'history' });
    await postMessage(channel.id, 'Hello from history');
    renderWithApi(view(channel.id));

    const text = await screen.findByText('Hello from history');
    const item = text.closest('article');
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

    const list = await screen.findByRole('log', { name: 'Channel messages' });
    expect((await within(list).findByText('bold')).tagName).toBe('STRONG');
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
    expect(queryClient.getQueryState(messagesQueryKey(channel.id))?.isInvalidated).toBe(false);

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
    expect(first.queryClient.getQueryState(messagesQueryKey(channel.id))?.isInvalidated).toBe(
      false,
    );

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

    const list = await screen.findByRole('log', { name: 'Channel messages' });
    await waitFor(async () => {
      const row = await within(list).findByText('Did not send');
      const article = row.closest('article');
      expect(article).not.toBeNull();
      expect(article).toHaveTextContent(/Not sent/);
      expect(within(article!).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });
    const article = within(list).getByText('Did not send').closest('article')!;
    // The live region is the only announcer: the row caption is no second alert, it describes
    // the row's buttons instead.
    expect(within(article).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(article).getByRole('button', { name: 'Retry' })).toHaveAccessibleDescription(
      /Not sent/,
    );
    // A 5xx may come from a proxy after the API stored the message: the row is only hidden.
    expect(within(article).getByRole('button', { name: 'Hide' })).toHaveAccessibleDescription(
      /Not sent/,
    );
    expect(within(article).queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    // The composer clears at once for the optimistic row.
    expect(input).toHaveValue('');
  });

  it(
    'shows a send an earlier page left unsent with Retry, and forgets it once sent (UL-194)',
    { timeout: 60_000 },
    async () => {
      vi.stubGlobal('indexedDB', new IDBFactory());
      try {
        const channel = await postChannel({ name: 'reloaded' });
        await postMessage(channel.id, 'Already there');
        // A closed page left this send in flight; the feed restores it for the signed-in user.
        const clientMsgId = uuidv7();
        const attachmentIds = [uuidv7()];
        const sent: unknown[] = [];
        server.use(
          http.post(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
            sent.push(await request.clone().json());
          }),
        );
        await saveStoredSend({
          clientMsgId,
          channelId: channel.id,
          userId: CURRENT_USER_ID,
          row: {
            clientMsgId,
            body: 'Left behind',
            attachmentIds,
            createdAt: Date.now(),
            status: 'pending',
          },
        });
        renderWithApi(view(channel.id));

        // The feed remounts once its first page loads: query it fresh every time.
        const feed = () => screen.getByRole('log', { name: 'Channel messages' });
        await waitFor(
          () => {
            expect(within(feed()).getByText('Left behind').closest('article')).toHaveTextContent(
              /Not sent: the page was closed before the server answered/,
            );
          },
          { timeout: 10_000 },
        );
        // It may have reached the server, so it can only be hidden, not dismissed as unsent. The
        // list stays hidden until it has measured its rows: wait until the buttons are accessible.
        expect(
          await within(feed()).findByRole('button', { name: 'Hide' }, { timeout: 10_000 }),
        ).toBeInTheDocument();
        fireEvent.click(await within(feed()).findByRole('button', { name: 'Retry' }));

        await waitFor(
          () => {
            const sent = within(feed()).getByText('Left behind').closest('article');
            expect(sent).not.toHaveTextContent(/Not sent/);
            expect(sent).toHaveAttribute('data-message-seq');
          },
          { timeout: 10_000 },
        );
        // With its files: the message would go out without them unnoticed.
        expect(sent).toEqual([{ clientMsgId, body: 'Left behind', attachmentIds }]);
        await waitFor(
          async () => {
            expect(await readStoredSends()).toEqual([]);
          },
          { timeout: 10_000 },
        );
      } finally {
        await closeOutboxStorage();
        vi.unstubAllGlobals();
      }
    },
  );

  it('retries a failed row with the same clientMsgId, then starts a new key for a new message', async () => {
    const channel = await postChannel({ name: 'retry' });
    const keys: string[] = [];
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
        const body = (await request.json()) as { clientMsgId: string; body: string };
        keys.push(body.clientMsgId);
        // The first attempt fails; the retry answers with the canonical message.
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
            version: 1,
            editedAt: null,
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

    const list = await screen.findByRole('log', { name: 'Channel messages' });
    let row = await within(list).findByText('Once');
    await waitFor(() => {
      expect(row.closest('article')).toHaveTextContent(/Not sent/);
    });
    // Query the button fresh from the mounted list: the virtual feed remounts and re-measures
    // row subtrees on data changes, so a held reference can be detached or briefly hidden.
    const retry = await within(list).findByRole('button', { name: 'Retry' });
    // A double click in one frame starts one request: the row turns pending synchronously.
    act(() => {
      fireEvent.click(retry);
      fireEvent.click(retry);
    });
    // The Retry button leaves with the failed row: focus goes to the composer, not the body.
    expect(input).toHaveFocus();
    await waitFor(() => {
      row = within(list).getByText('Once');
      expect(row.closest('article')).not.toHaveTextContent(/Not sent/);
      expect(row.closest('article')).toHaveAttribute('data-message-seq', '1');
    });

    await user.type(input, 'Twice');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await within(list).findByText('Twice')).toBeInTheDocument();

    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('hides a failed row with an unknown outcome, reads the feed again and focuses the composer', async () => {
    const channel = await postChannel({ name: 'hide' });
    const reads = vi.fn();
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
      http.get(`*/api/channels/${channel.id}/messages`, () => {
        reads();
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    const input = await screen.findByLabelText('Message');
    await user.type(input, 'Gone');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    const list = await screen.findByRole('log', { name: 'Channel messages' });
    await waitFor(async () => {
      const row = await within(list).findByText('Gone');
      expect(row.closest('article')).toHaveTextContent(/Not sent/);
    });
    const readsBefore = reads.mock.calls.length;

    // Query the button fresh from the mounted list: the virtual feed remounts and re-measures
    // row subtrees on data changes, so a held reference can be detached or briefly hidden.
    await user.click(await within(list).findByRole('button', { name: 'Hide' }));

    await waitFor(() => {
      expect(within(list).queryByText('Gone')).not.toBeInTheDocument();
    });
    // The server may have stored it after all: the newest page is read again to show it.
    await waitFor(() => {
      expect(reads.mock.calls.length).toBeGreaterThan(readsBefore);
    });
    expect(input).toHaveFocus();
  });

  it('deletes a rejected send without re-rendering confirmed messages', async () => {
    const channel = await postChannel({ name: 'delete-rerender' });
    await postMessage(channel.id, 'first confirmed');
    await postMessage(channel.id, 'second confirmed');
    await postMessage(channel.id, 'third confirmed');
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, () =>
        HttpResponse.json(
          { statusCode: 403, code: 'message.send_forbidden', message: 'Forbidden' },
          { status: 403 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    const list = await screen.findByRole('log', { name: 'Channel messages' });
    await within(list).findByText('third confirmed');
    const input = screen.getByLabelText('Message');
    await user.type(input, 'Rejected');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(async () => {
      const row = await within(list).findByText('Rejected');
      expect(row.closest('article')).toHaveTextContent(/Not sent/);
    });

    // A rejected send certainly was not stored: it can be deleted.
    const deleteButton = await within(list).findByRole('button', { name: 'Delete' });
    markdownRenderLog.length = 0;
    act(() => {
      fireEvent.click(deleteButton);
    });

    await waitFor(() => {
      expect(within(list).queryByText('Rejected')).not.toBeInTheDocument();
    });
    // Memoized rows skip the outgoing update: a full feed would otherwise re-parse every row's
    // Markdown in the same commit (UL-193). Only the outgoing row may render.
    const confirmedBodies = ['first confirmed', 'second confirmed', 'third confirmed'];
    expect(markdownRenderLog.filter((body) => confirmedBodies.includes(body))).toEqual([]);
    expect(input).toHaveFocus();
  });

  it('moves focus to the feed when the composer cannot take it after a Delete', async () => {
    const channel = await postChannel({ name: 'delete-focus-fallback' });
    // A confirmed message keeps the feed (and its focusable list) mounted after the Delete.
    await postMessage(channel.id, 'already here');
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, () =>
        HttpResponse.json(
          { statusCode: 403, code: 'message.send_forbidden', message: 'Forbidden' },
          { status: 403 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    const input = await screen.findByLabelText('Message');
    await user.type(input, 'Rejected');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    const list = await screen.findByRole('log', { name: 'Channel messages' });
    const deleteButton = await within(list).findByRole('button', { name: 'Delete' });

    // The channel got archived meanwhile: the composer is disabled and cannot take focus.
    (input as HTMLTextAreaElement).disabled = true;
    await user.click(deleteButton);

    await waitFor(() => {
      expect(within(list).queryByText('Rejected')).not.toBeInTheDocument();
    });
    expect(list).toHaveFocus();
  });

  it('offers no Cancel on an in-flight send: the server may already have stored it', async () => {
    const channel = await postChannel({ name: 'no-cancel' });
    let releasePost = () => {};
    const postHeld = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, async () => {
        await postHeld;
        return HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 });
      }),
    );
    try {
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const input = await screen.findByLabelText('Message');
      await user.type(input, 'first pending');
      await user.click(screen.getByRole('button', { name: 'Send' }));
      const list = await screen.findByRole('log', { name: 'Channel messages' });
      await within(list).findByText('first pending');

      // The submit button is not blocked by the sending indicator, so Enter submits a new
      // draft while another send is in flight.
      await user.type(input, 'second pending');
      await user.keyboard('{Enter}');
      const secondRow = await within(list).findByText('second pending');
      await waitFor(() => {
        expect(secondRow.closest('article')).toHaveTextContent(/Sending/);
      });
      expect(within(list).getByText('first pending').closest('article')).toHaveTextContent(
        /Sending/,
      );
      expect(within(list).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Sending…' })).toHaveAttribute('data-loading');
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

      const list = await screen.findByRole('log', { name: 'Channel messages' });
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

  /**
   * The history-view tests render ~600 messages through ten page reads and two virtual-list
   * remounts. Under a fully parallel `check:all` run a single positive-event wait can starve
   * past the 1 s testing-library default (observed: the remounted list's window stayed empty
   * for over 1 s while the suite took 4.6 s of CPU); this is CPU headroom, not a timing crutch.
   */
  const HISTORY_WAIT_MS = 5_000;

  /** A full canonical message of the generated history feed. */
  function historyMessage(channelId: string, seq: number) {
    const n = String(seq).padStart(12, '0');
    return {
      id: `10000000-0000-7000-8000-${n}`,
      seq: String(seq),
      channelId,
      authorId: '019a8f00-0000-7000-8000-000000000004',
      clientMsgId: `20000000-0000-7000-8000-${n}`,
      body: `history ${String(seq)}`,
      createdAt: new Date(1_700_000_000_000 + seq * 60_000).toISOString(),
      version: 1,
      editedAt: null,
    };
  }

  /**
   * Serves 600 generated messages for the channel and scrolls up until the live page is evicted
   * (`CHANNEL_MESSAGES_MAX_PAGES` + 1 reads): the feed is then in history view.
   */
  async function enterHistoryView(
    channelId: string,
    feed: HTMLElement,
    queryClient: ReturnType<typeof renderWithApi>['queryClient'],
  ) {
    // Virtuoso keeps the reading position after a prepend by scrolling down in a later frame.
    // Each read waits for that scroll: landing after the next step, it would move a position the
    // test has just set.
    const prependSettled = () =>
      waitFor(
        () => {
          expect(feed.scrollTop).toBeGreaterThan(0);
        },
        { timeout: HISTORY_WAIT_MS },
      );
    // As a person scrolls: right after an arrival, a scroll without input is the list settling.
    const scrollToTop = () => {
      fireEvent.wheel(feed, { deltaY: -100 });
      feed.scrollTop = 0;
      fireEvent.scroll(feed);
    };
    for (let expected = 2; expected <= 10; expected += 1) {
      scrollToTop();
      await waitFor(
        () => {
          expect(
            queryClient.getQueryData<InfiniteData<unknown>>(messagesQueryKey(channelId))?.pages,
          ).toHaveLength(expected);
        },
        { timeout: HISTORY_WAIT_MS },
      );
      await prependSettled();
    }
    scrollToTop();
    // The last read evicted the live page: the feed offers the way back to the latest messages.
    await screen.findByRole(
      'button',
      { name: 'Back to latest messages' },
      { timeout: HISTORY_WAIT_MS },
    );
    await prependSettled();
  }

  function serveGeneratedHistory(channelId: string, newest: number) {
    server.use(
      http.get(`*/api/channels/${channelId}/messages`, ({ request }) => {
        const beforeSeq = new URL(request.url).searchParams.get('beforeSeq');
        const end = beforeSeq === null ? newest : Number(beforeSeq) - 1;
        const start = Math.max(1, end - CHANNEL_MESSAGES_LIMIT + 1);
        return HttpResponse.json({
          messages: Array.from({ length: end - start + 1 }, (_, index) =>
            historyMessage(channelId, start + index),
          ),
          hasMore: start > 1,
        });
      }),
    );
  }

  it('counts a live message while the newest page is outside the history window', async () => {
    const channel = await postChannel({ name: 'live-message-in-history' });
    serveGeneratedHistory(channel.id, 600);
    const restore = layOutFeed();
    try {
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await within(feed).findByText('history 600');
      await enterHistoryView(channel.id, feed, queryClient);
      fireEvent.wheel(feed, { deltaY: -100 });
      feed.scrollTop = 180;
      fireEvent.scroll(feed);

      serveGeneratedHistory(channel.id, 601);
      const incoming = {
        ...historyMessage(channel.id, 601),
        authorId: PEER_ID,
        deletedAt: null,
        deletedByModerator: false,
      };
      act(() => {
        applyMessageNewEvent(queryClient, channel.id, { message: incoming }, CURRENT_USER_ID);
      });

      expect(feed.scrollTop).toBe(180);
      expect(within(feed).queryByText('history 601')).not.toBeInTheDocument();
      const pill = await screen.findByRole('button', { name: '1 new message' });
      act(() => {
        applyMessageNewEvent(queryClient, channel.id, { message: incoming }, CURRENT_USER_ID);
      });
      expect(pill).toHaveAccessibleName('1 new message');
      await user.click(pill);
      const latestFeed = await screen.findByRole('log', { name: 'Channel messages' });
      expect(await within(latestFeed).findByText('history 601')).toBeInTheDocument();
      expect(pill).not.toBeInTheDocument();
    } finally {
      restore();
    }
  }, 20_000);

  it('counts a missed message on reconnect without replacing the open history window', async () => {
    const channel = await postChannel({ name: 'reconnect-in-history' });
    serveGeneratedHistory(channel.id, 600);
    const restore = layOutFeed();
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await within(feed).findByText('history 600');
      await enterHistoryView(channel.id, feed, queryClient);
      fireEvent.wheel(feed, { deltaY: -100 });
      feed.scrollTop = 180;
      fireEvent.scroll(feed);
      const queryKey = messagesQueryKey(channel.id);
      const historyWindow = queryClient.getQueryData(queryKey);
      const missed = { ...historyMessage(channel.id, 601), authorId: PEER_ID };
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
          if (new URL(request.url).searchParams.get('afterSeq') === '600') {
            return HttpResponse.json({ messages: [missed], hasMore: false });
          }
        }),
      );

      await act(async () => {
        await catchUpChannelMessages(queryClient, channel.id);
      });

      expect(queryClient.getQueryData(queryKey)).toBe(historyWindow);
      expect(feed.scrollTop).toBe(180);
      expect(within(feed).queryByText('history 601')).not.toBeInTheDocument();
      const pill = await screen.findByRole('button', { name: '1 new message' });
      expect(pill).toBeVisible();

      await act(async () => {
        await catchUpChannelMessages(queryClient, channel.id);
      });
      expect(pill).toHaveAccessibleName('1 new message');
      expect(queryClient.getQueryData(queryKey)).toBe(historyWindow);
    } finally {
      restore();
    }
  }, 20_000);

  it.each([
    { refresh: 'reconnect', missedCount: 105 },
    { refresh: 'reconnect', missedCount: 40 },
    { refresh: 'background-refetch', missedCount: 105 },
    { refresh: 'background-refetch', missedCount: 40 },
  ])(
    'keeps the reader in place when $refresh finds $missedCount missed messages',
    async ({ refresh, missedCount }) => {
      const channel = await postChannel({ name: `history-${refresh}-${String(missedCount)}` });
      serveGeneratedHistory(channel.id, 20);
      const restore = layOutFeed();
      try {
        const user = userEvent.setup();
        const { queryClient } = renderWithApi(view(channel.id));
        const feed = await screen.findByRole('log', { name: 'Channel messages' });
        await within(feed).findByText('history 20');
        feed.scrollTop = 180;
        fireEvent.scroll(feed);
        const readingMessage = await within(feed).findByText('history 4');

        const history = Array.from({ length: 20 }, (_, index) =>
          historyMessage(channel.id, index + 1),
        );
        const missed = Array.from({ length: missedCount }, (_, index) => ({
          ...historyMessage(channel.id, index + 21),
          authorId: PEER_ID,
        }));
        const stored = [...history, ...missed];
        server.use(
          http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
            const params = new URL(request.url).searchParams;
            if (params.has('beforeSeq')) return;
            const limit = Number(params.get('limit') ?? CHANNEL_MESSAGES_LIMIT);
            const afterSeq = params.get('afterSeq');
            const matching =
              afterSeq === null
                ? stored
                : stored.filter(({ seq }) => Number(seq) > Number(afterSeq));
            return HttpResponse.json({
              messages: afterSeq === null ? matching.slice(-limit) : matching.slice(0, limit),
              hasMore: matching.length > limit,
            });
          }),
        );

        const queryKey = messagesQueryKey(channel.id);
        await act(async () => {
          if (refresh === 'reconnect') {
            await catchUpChannelMessages(queryClient, channel.id);
          } else {
            await queryClient.refetchQueries({ queryKey });
          }
        });

        expect(screen.getByRole('log', { name: 'Channel messages' })).toBe(feed);
        expect(readingMessage).toBeInTheDocument();
        expect(feed.scrollTop).toBe(180);
        const pillLabel = `${String(missedCount)} new messages`;
        const pill = await screen.findByRole('button', { name: pillLabel });
        await act(async () => {
          await queryClient.refetchQueries({ queryKey });
        });
        expect(readingMessage).toBeInTheDocument();
        expect(feed.scrollTop).toBe(180);
        expect(pill).toHaveAccessibleName(pillLabel);

        await user.click(pill);
        const latestFeed = await screen.findByRole('log', { name: 'Channel messages' });
        expect(
          await within(latestFeed).findByText(`history ${String(20 + missedCount)}`),
        ).toBeInTheDocument();
        expect(pill).not.toBeInTheDocument();
      } finally {
        restore();
      }
    },
  );

  it(
    'shows a failed 5xx send from the history view at the newest end',
    { timeout: 4 * HISTORY_WAIT_MS },
    async () => {
      const channel = await postChannel({ name: 'history-5xx' });
      serveGeneratedHistory(channel.id, 600);
      server.use(
        http.post(`*/api/channels/${channel.id}/messages`, () =>
          HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
        ),
      );
      const restore = layOutFeed();
      try {
        const user = userEvent.setup();
        const { queryClient } = renderWithApi(view(channel.id));
        const feed = await screen.findByRole('log', { name: 'Channel messages' });
        await within(feed).findByText('history 600', undefined, { timeout: HISTORY_WAIT_MS });
        await enterHistoryView(channel.id, feed, queryClient);

        await user.type(screen.getByLabelText('Message'), 'lost from history');
        await user.click(screen.getByRole('button', { name: 'Send' }));

        // The submit returned the feed to the latest page instead of leaving the failure outside
        // the old history window (UL-193): no history mode, and the reset remounted the list.
        await waitFor(
          () => {
            expect(
              screen.queryByRole('button', { name: 'Back to latest messages' }),
            ).not.toBeInTheDocument();
          },
          { timeout: HISTORY_WAIT_MS },
        );
        await waitFor(
          () => {
            const data = queryClient.getQueryData<InfiniteData<{ messages: { seq: string }[] }>>(
              messagesQueryKey(channel.id),
            );
            expect(data?.pageParams[0]).toBeNull();
            expect(data?.pages).toHaveLength(1);
            expect(data?.pages[0]?.messages.at(-1)?.seq).toBe('600');
          },
          { timeout: HISTORY_WAIT_MS },
        );

        // The remounted list opens at its newest end: the newest confirmed message and the
        // failed row with Retry are mounted together, the failed row after it.
        const latestFeed = await screen.findByRole('log', { name: 'Channel messages' });
        const newestConfirmed = await within(latestFeed).findByText('history 600', undefined, {
          timeout: HISTORY_WAIT_MS,
        });
        const failedRow = await within(latestFeed).findByText('lost from history', undefined, {
          timeout: HISTORY_WAIT_MS,
        });
        const failedArticle = failedRow.closest('article');
        expect(failedArticle).toHaveTextContent(/Not sent/);
        expect(
          await within(latestFeed).findByRole(
            'button',
            { name: 'Retry' },
            { timeout: HISTORY_WAIT_MS },
          ),
        ).toBeInTheDocument();
        expect(
          newestConfirmed.compareDocumentPosition(failedArticle!) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
      } finally {
        restore();
      }
    },
  );

  it(
    'shows a failed offline send from the history view at the newest end',
    { timeout: 4 * HISTORY_WAIT_MS },
    async () => {
      const channel = await postChannel({ name: 'history-offline' });
      serveGeneratedHistory(channel.id, 600);
      const restore = layOutFeed();
      try {
        const user = userEvent.setup();
        const { queryClient } = renderWithApi(view(channel.id));
        const feed = await screen.findByRole('log', { name: 'Channel messages' });
        await within(feed).findByText('history 600', undefined, { timeout: HISTORY_WAIT_MS });
        await enterHistoryView(channel.id, feed, queryClient);

        onlineManager.setOnline(false);
        Object.defineProperty(window.navigator, 'onLine', {
          value: false,
          configurable: true,
          writable: true,
        });
        try {
          await user.type(screen.getByLabelText('Message'), 'lost offline');
          await user.click(screen.getByRole('button', { name: 'Send' }));

          // The submit left the history view at once: the fail-fast row is on screen even while
          // the latest page cannot load offline (the refetch is paused until the network is back).
          await waitFor(
            () => {
              expect(
                screen.queryByRole('button', { name: 'Back to latest messages' }),
              ).not.toBeInTheDocument();
            },
            { timeout: HISTORY_WAIT_MS },
          );
          const offlineFeed = await screen.findByRole('log', { name: 'Channel messages' });
          const offlineRow = await within(offlineFeed).findByText('lost offline', undefined, {
            timeout: HISTORY_WAIT_MS,
          });
          expect(offlineRow.closest('article')).toHaveTextContent(/Not sent/);
          expect(
            await within(offlineFeed).findByRole(
              'button',
              { name: 'Retry' },
              { timeout: HISTORY_WAIT_MS },
            ),
          ).toBeInTheDocument();
        } finally {
          onlineManager.setOnline(true);
          Object.defineProperty(window.navigator, 'onLine', {
            value: true,
            configurable: true,
            writable: true,
          });
        }

        // Back online the latest page arrives under the failed row, which keeps the newest end:
        // the remounted list opens on both, the failed row after the newest confirmed message.
        await waitFor(
          () => {
            const data = queryClient.getQueryData<InfiniteData<{ messages: { seq: string }[] }>>(
              messagesQueryKey(channel.id),
            );
            expect(data?.pageParams[0]).toBeNull();
            expect(data?.pages).toHaveLength(1);
            expect(data?.pages[0]?.messages.at(-1)?.seq).toBe('600');
          },
          { timeout: HISTORY_WAIT_MS },
        );
        const latestFeed = await screen.findByRole('log', { name: 'Channel messages' });
        const newestConfirmed = await within(latestFeed).findByText('history 600', undefined, {
          timeout: HISTORY_WAIT_MS,
        });
        const failedRow = await within(latestFeed).findByText('lost offline', undefined, {
          timeout: HISTORY_WAIT_MS,
        });
        const failedArticle = failedRow.closest('article');
        expect(failedArticle).toHaveTextContent(/Not sent/);
        expect(
          newestConfirmed.compareDocumentPosition(failedArticle!) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
      } finally {
        restore();
      }
    },
  );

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
            version: 1,
            editedAt: null,
          },
          { status: 201 },
        );
      }),
    );
    try {
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const input = await screen.findByLabelText('Message');
      await user.type(input, 'wait');
      await user.click(screen.getByRole('button', { name: 'Send' }));

      const list = await screen.findByRole('log', { name: 'Channel messages' });
      const row = await within(list).findByText('wait');
      expect(row.closest('article')).toHaveTextContent(/Sending/);
      releasePost();
      await waitFor(() => {
        expect(within(list).getByText('wait').closest('article')).not.toHaveTextContent(/Sending/);
      });
    } finally {
      releasePost();
    }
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

    const list = await screen.findByRole('log', { name: 'Channel messages' });
    await waitFor(async () => {
      const row = await within(list).findByText('dup');
      const article = row.closest('article');
      expect(article).not.toBeNull();
      expect(article).toHaveTextContent(
        'This message key was already used for another message. Send the message again.',
      );
      // The HTTP status is not shown to the reader.
      expect(article).not.toHaveTextContent('409');
      expect(within(article!).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    });
  });

  it('keeps a send that its key cannot carry, to copy or delete, beside the other text (UL-1051)', async () => {
    const channel = await postChannel({ name: 'key-replaced' });
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, () =>
        HttpResponse.json(
          { statusCode: 409, code: 'message.client_msg_id_reused', message: 'Reused' },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    // Its answer was lost, and the page was closed since.
    addPendingChannelSend(channel.id, {
      clientMsgId: uuidv7(),
      body: `<@${PEER_ID}> earlier`,
      draft: { text: '@Ann earlier', mentions: [{ label: 'Ann', userId: PEER_ID }] },
      createdAt: Date.now(),
      status: 'failed',
      failure: { retryable: true, reason: 'interrupted', outcomeUnknown: true },
      uncertain: true,
    });
    setChannelDraft(channel.id, 'typed since');
    renderWithApi(view(channel.id));

    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    await user.click(await screen.findByRole('button', { name: 'Copy my text' }));
    expect(writeText).toHaveBeenCalledWith('@Ann earlier');
    expect(screen.getByLabelText('Message')).toHaveValue('typed since');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(screen.queryByText(/earlier/)).not.toBeInTheDocument();
    });
  });

  it('announces an answered send as sent although its message was edited since (UL-1051)', async () => {
    const channel = await postChannel({ name: 'answered-edited' });
    const clientMsgId = uuidv7();
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, () =>
        HttpResponse.json(
          {
            id: uuidv7(),
            clientMsgId,
            channelId: channel.id,
            authorId: CURRENT_USER_ID,
            seq: '1',
            body: 'edited elsewhere',
            createdAt: new Date().toISOString(),
            deletedAt: null,
            deletedByModerator: false,
            version: 2,
            editedAt: new Date().toISOString(),
          },
          { status: 201 },
        ),
      ),
    );
    addPendingChannelSend(channel.id, {
      clientMsgId,
      body: 'earlier',
      draft: { text: 'earlier', mentions: [] },
      createdAt: Date.now(),
      status: 'failed',
      failure: { retryable: true, reason: 'interrupted', outcomeUnknown: true },
      uncertain: true,
    });
    const user = userEvent.setup();
    renderWithApi(view(channel.id));
    await user.click(await screen.findByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('edited elsewhere')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('status', { name: 'Send status' })).toHaveTextContent('Message sent');
    });
    expect(screen.queryByText('earlier')).not.toBeInTheDocument();
  });

  it('announces the first send into an empty channel from the same live region', async () => {
    const channel = await postChannel({ name: 'announce-empty' });
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    expect(await screen.findByText('No messages in this channel yet')).toBeInTheDocument();
    // The live region exists before the first row does, so its first change is announced.
    const status = screen.getByRole('status', { name: 'Send status' });

    await user.type(screen.getByLabelText('Message'), 'first ever');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await screen.findByRole('log', { name: 'Channel messages' });
    expect(screen.getByRole('status', { name: 'Send status' })).toBe(status);
    await waitFor(() => {
      expect(status).toHaveTextContent(/Sending message|Message sent/);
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
            version: 1,
            editedAt: null,
          },
          { status: 201 },
        );
      }),
    );
    try {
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
    } finally {
      releasePost();
    }
  });

  it('resets the send-status announcement when switching channels', async () => {
    const first = await postChannel({ name: 'announce-first' });
    const second = await postChannel({ name: 'announce-second' });
    await postMessage(second.id, 'existing');
    server.use(
      http.post(`*/api/channels/${first.id}/messages`, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    const { rerender } = renderWithApi(view(first.id));

    await user.type(await screen.findByLabelText('Message'), 'x');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    const status = screen.getByRole('status', { name: 'Send status' });
    await waitFor(() => {
      expect(status).toHaveTextContent('Message not sent');
    });

    rerender(view(second.id));
    await screen.findByRole('log', { name: 'Channel messages' });
    const emptyStatus = screen.getByRole('status', { name: 'Send status' });
    expect(emptyStatus).toHaveTextContent('');
  });

  it('does not replay the old announcement when switching back to the original channel', async () => {
    const first = await postChannel({ name: 'announce-back-a' });
    const second = await postChannel({ name: 'announce-back-b' });
    await postMessage(second.id, 'existing');
    server.use(
      http.post(`*/api/channels/${first.id}/messages`, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    const { rerender } = renderWithApi(view(first.id));

    await user.type(await screen.findByLabelText('Message'), 'x');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    const status = screen.getByRole('status', { name: 'Send status' });
    await waitFor(() => {
      expect(status).toHaveTextContent('Message not sent');
    });

    rerender(view(second.id));
    await screen.findByRole('log', { name: 'Channel messages' });

    rerender(view(first.id));
    await screen.findByRole('log', { name: 'Channel messages' });
    expect(screen.getByRole('status', { name: 'Send status' })).toHaveTextContent('');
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

  it('keeps the composer outgoing row when the POST falls below the boundary and the reset fails', async () => {
    const channel = await postChannel({ name: 'composer-below' });
    let failGets = false;
    server.use(
      http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
        const beforeSeq = new URL(request.url).searchParams.get('beforeSeq');
        if (beforeSeq !== null) return HttpResponse.json({ messages: [], hasMore: false });
        if (failGets) return HttpResponse.error();
        const messages = Array.from({ length: 55 }, (_, index) => ({
          id: uuidv7(),
          seq: String(index + 1),
          channelId: channel.id,
          authorId: CURRENT_USER_ID,
          clientMsgId: uuidv7(),
          body: `seed ${String(index + 1)}`,
          createdAt: new Date().toISOString(),
          version: 1,
          editedAt: null,
        }));
        return HttpResponse.json({ messages, hasMore: true });
      }),
      http.post(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
        const body = (await request.json()) as { clientMsgId: string; body: string };
        return HttpResponse.json(
          {
            id: uuidv7(),
            seq: '5',
            channelId: channel.id,
            authorId: CURRENT_USER_ID,
            clientMsgId: body.clientMsgId,
            body: body.body,
            createdAt: new Date().toISOString(),
            version: 1,
            editedAt: null,
          },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(view(channel.id));
    const restoreLayout = layOutFeed();
    // The failed reset leaves the outgoing row alone in the feed: its height must shrink with it.
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      const list = this.querySelector<HTMLElement>('[data-testid="virtuoso-item-list"]');
      if (!list) return 0;
      const unmounted = parseFloat(list.style.paddingTop) + parseFloat(list.style.paddingBottom);
      return Math.max(300, (unmounted || 0) + list.childElementCount * 60);
    });
    // A browser never leaves the offset beyond the end of content that got shorter; jsdom does.
    const readTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')?.get;
    const top = vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (
      this: Element,
    ) {
      return Math.min(Number(readTop?.call(this)), this.scrollHeight - this.clientHeight);
    });

    await screen.findByRole('log', { name: 'Channel messages' });
    await screen.findByText('seed 55');

    // Turn the single loaded page into a newest page that starts above the send (seq 51..55)
    // backed by an older page (seq 1..50), so the own seq 5 is below the loaded boundary.
    const cached = queryClient.getQueryData<
      InfiniteData<{ messages: { seq: string }[]; hasMore: boolean; offset?: number }>
    >(messagesQueryKey(channel.id));
    const all = cached?.pages[0]?.messages ?? [];
    queryClient.setQueryData(messagesQueryKey(channel.id), {
      pages: [
        { messages: all.slice(-5), hasMore: true },
        { messages: all.slice(0, -5), hasMore: true, offset: -(all.length - 5) },
      ],
      pageParams: [
        null,
        { beforeSeq: all[all.length - 5]?.seq ?? '51', endOffset: -(all.length - 5) },
      ],
    });

    failGets = true;
    const textarea = screen.getByLabelText('Message');
    await user.type(textarea, 'below boundary');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(queryClient.getQueryState(messagesQueryKey(channel.id))?.status).toBe('error');
    });
    const row = await screen.findByText('below boundary');
    const article = row.closest('article');
    expect(article).not.toBeNull();
    await waitFor(() => {
      expect(article).toHaveTextContent(/Sending/);
    });
    top.mockRestore();
    restoreLayout();
  });

  it('loads older messages on scroll and keeps the feed visible when the request fails', async () => {
    const channel = await postChannel({ name: 'older-history' });
    for (let i = 1; i <= 51; i += 1) await postMessage(channel.id, `old ${String(i)}`);
    const historyRead = vi.fn();
    server.use(
      http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
        const beforeSeq = new URL(request.url).searchParams.get('beforeSeq');
        if (beforeSeq === null) return;
        historyRead(beforeSeq);
        if (historyRead.mock.calls.length === 1) {
          return HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 });
        }
      }),
    );
    const restore = layOutFeed();
    try {
      const user = userEvent.setup();
      renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await within(feed).findByText('old 51');
      expect(historyRead).not.toHaveBeenCalled();
      feed.scrollTop = 0;
      fireEvent.scroll(feed);

      const retry = await screen.findByRole('button', { name: 'Retry loading older messages' });
      expect(within(feed).getByText('old 2')).toBeInTheDocument();
      await user.click(retry);
      expect(await within(feed).findByText('old 1')).toBeInTheDocument();
      expect(within(feed).getByText('old 2')).toBeInTheDocument();
      expect(historyRead.mock.calls).toEqual([['2'], ['2']]);
    } finally {
      restore();
    }
  });

  it('scrolls from history to an optimistic send before the server replies', async () => {
    const channel = await postChannel({ name: 'full-page' });
    for (let i = 1; i <= 50; i += 1) await postMessage(channel.id, `old ${String(i)}`);
    const { promise: postHeld, resolve: releasePost } = Promise.withResolvers<undefined>();
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
        await postHeld;
        const { clientMsgId, body } = (await request.json()) as {
          clientMsgId: string;
          body: string;
        };
        return HttpResponse.json(
          { ...historyMessage(channel.id, 51), clientMsgId, body },
          { status: 201 },
        );
      }),
    );
    const restore = layOutFeed();
    try {
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const list = await screen.findByRole('log', { name: 'Channel messages' });
      expect(await within(list).findByText('old 50')).toBeInTheDocument();
      expect(within(list).queryByText('old 1')).not.toBeInTheDocument();
      // The sender had scrolled up to read: their own message still brings them to the end.
      list.scrollTop = 0;
      fireEvent.scroll(list);
      expect(await within(list).findByText('old 1')).toBeInTheDocument();
      expect(within(list).queryByText('old 50')).not.toBeInTheDocument();
      await user.type(screen.getByLabelText('Message'), 'newest');
      await user.click(screen.getByRole('button', { name: 'Send' }));

      const optimisticMessage = await within(list).findByText('newest');
      expect(optimisticMessage.closest('article')).toHaveTextContent(/Sending/);
      expect(within(list).queryByText('old 2')).not.toBeInTheDocument();
      releasePost(undefined);
      // The 201 replaces the outgoing row with the canonical message (its server id and seq).
      const canonicalId = historyMessage(channel.id, 51).id;
      await waitFor(() => {
        const rows = within(list)
          .getAllByText('newest')
          .map((text) => text.closest('article'));
        expect(rows).toHaveLength(1);
        expect(rows[0]).toHaveAttribute('data-message-id', canonicalId);
        expect(rows[0]).toHaveAttribute('data-message-seq', '51');
        expect(rows[0]).not.toHaveTextContent(/Sending|Not sent/);
      });
    } finally {
      releasePost(undefined);
      restore();
    }
  });

  /** jsdom lays nothing out: a 1000 px feed in a 300 px window. */
  function layOutFeed() {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
    const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
    const previousScrollBy = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollBy');
    Object.defineProperty(HTMLElement.prototype, 'scrollBy', {
      configurable: true,
      value(this: HTMLElement, options: ScrollToOptions) {
        this.scrollTop = Math.max(0, this.scrollTop + (options.top ?? 0));
        setTimeout(() => {
          if (this.isConnected) this.dispatchEvent(new Event('scroll'));
        }, 0);
      },
    });
    return () => {
      height.mockRestore();
      client.mockRestore();
      if (previousScrollBy) {
        Object.defineProperty(HTMLElement.prototype, 'scrollBy', previousScrollBy);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollBy');
      }
    };
  }

  it.each([
    { distance: 48, follows: true },
    { distance: 49, follows: false },
  ])('handles an incoming message at $distance px from the end', async ({ distance, follows }) => {
    const channel = await postChannel({ name: `follow-threshold-${String(distance)}` });
    serveGeneratedHistory(channel.id, 20);
    const restore = layOutFeed();
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const list = await screen.findByRole('log', { name: 'Channel messages' });
      await within(list).findByText('history 20');
      const readingOffset = list.scrollHeight - list.clientHeight - distance;
      list.scrollTop = readingOffset;
      fireEvent.scroll(list);

      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, () =>
          HttpResponse.json({
            messages: [
              ...Array.from({ length: 20 }, (_, index) => historyMessage(channel.id, index + 1)),
              { ...historyMessage(channel.id, 21), authorId: PEER_ID },
            ],
            hasMore: false,
          }),
        ),
      );
      await queryClient.refetchQueries({ queryKey: messagesQueryKey(channel.id) });

      if (follows) {
        // VirtuosoMockContext moves the rendered window without writing DOM scrollTop.
        expect(await within(list).findByText('history 21')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '1 new message' })).not.toBeInTheDocument();
      } else {
        expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();
        expect(list.scrollTop).toBe(readingOffset);
        expect(within(list).queryByText('history 21')).not.toBeInTheDocument();
      }
    } finally {
      restore();
    }
  });

  it('keeps the reader in place and shows a count when someone else sends a message', async () => {
    const channel = await postChannel({ name: 'reading-history' });
    const history = Array.from({ length: 20 }, (_, index) => historyMessage(channel.id, index + 1));
    serveGeneratedHistory(channel.id, 20);
    const restore = layOutFeed();
    try {
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(view(channel.id));
      const list = await screen.findByRole('log', { name: 'Channel messages' });
      await within(list).findByText('history 20');
      list.scrollTop = 100;
      fireEvent.scroll(list);
      expect(await within(list).findByText('history 3')).toBeInTheDocument();

      const incoming = {
        ...historyMessage(channel.id, 21),
        authorId: PEER_ID,
        body: 'arrived while reading',
      };
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, () =>
          HttpResponse.json({ messages: [...history, incoming], hasMore: false }),
        ),
      );
      await queryClient.refetchQueries({ queryKey: messagesQueryKey(channel.id) });

      expect(list.scrollTop).toBe(100);
      expect(within(list).queryByText('arrived while reading')).not.toBeInTheDocument();
      expect(within(list).getByText('history 3')).toBeInTheDocument();
      const newer = await screen.findByRole('button', { name: '1 new message' });
      await user.click(newer);
      expect(await within(list).findByText('arrived while reading')).toBeInTheDocument();
      expect(newer).not.toBeInTheDocument();
    } finally {
      restore();
    }
  });

  it('counts a batch of new messages once and preserves the reading position on refetch', async () => {
    const channel = await postChannel({ name: 'new-message-batch' });
    const history = Array.from({ length: 20 }, (_, index) => historyMessage(channel.id, index + 1));
    const incoming = [21, 22].map((seq) => ({
      ...historyMessage(channel.id, seq),
      authorId: PEER_ID,
    }));
    serveGeneratedHistory(channel.id, 20);
    const restore = layOutFeed();
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const list = await screen.findByRole('log', { name: 'Channel messages' });
      await within(list).findByText('history 20');
      list.scrollTop = 100;
      fireEvent.scroll(list);
      await within(list).findByText('history 3');

      let thirdMessageBody = 'history 3';
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, () =>
          HttpResponse.json({
            messages: [
              ...history.map((message) =>
                message.seq === '3' ? { ...message, body: thirdMessageBody } : message,
              ),
              ...incoming,
            ],
            hasMore: false,
          }),
        ),
      );
      const queryKey = messagesQueryKey(channel.id);
      await queryClient.refetchQueries({ queryKey });
      expect(await screen.findByRole('button', { name: '2 new messages' })).toBeVisible();
      expect(list.scrollTop).toBe(100);

      // The visible edit shows that the second response reached the feed.
      thirdMessageBody = 'history 3 edited';
      await queryClient.refetchQueries({ queryKey });
      expect(await within(list).findByText('history 3 edited')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '2 new messages' })).toBeVisible();
      expect(list.scrollTop).toBe(100);
    } finally {
      restore();
    }
  });

  it('preserves the oldest open message when a live message arrives on a full page', async () => {
    const channel = await postChannel({ name: 'live-message-on-full-page' });
    serveGeneratedHistory(channel.id, 50);
    const restore = layOutFeed();
    try {
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await within(feed).findByText('history 50');
      feed.scrollTop = 0;
      fireEvent.scroll(feed);
      const readingMessage = await within(feed).findByText('history 1');
      const incoming = {
        ...historyMessage(channel.id, 51),
        authorId: PEER_ID,
        deletedAt: null,
        deletedByModerator: false,
      };

      serveGeneratedHistory(channel.id, 51);
      act(() => {
        applyMessageNewEvent(queryClient, channel.id, { message: incoming }, CURRENT_USER_ID);
      });

      const pill = await screen.findByRole('button', { name: '1 new message' });
      expect(pill).toBeVisible();
      expect(readingMessage).toBeInTheDocument();
      expect(feed.scrollTop).toBe(0);

      await user.click(pill);
      const latestFeed = await screen.findByRole('log', { name: 'Channel messages' });
      expect(await within(latestFeed).findByText('history 51')).toBeInTheDocument();
      expect(pill).not.toBeInTheDocument();
    } finally {
      restore();
    }
  });

  it('keeps an older page that was loading when a catch-up pinned the reading window', async () => {
    const channel = await postChannel({ name: 'pinned-while-loading-older' });
    serveGeneratedHistory(channel.id, 100);
    const restore = layOutFeed();
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await within(feed).findByText('history 100');

      // The older page (1..50) is held while a catch-up finds message 101 and pins the window.
      const { promise: olderHeld, resolve: releaseOlder } = Promise.withResolvers<undefined>();
      const olderRead = vi.fn();
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
          const params = new URL(request.url).searchParams;
          const afterSeq = params.get('afterSeq');
          if (afterSeq !== null) {
            const messages =
              Number(afterSeq) < 101
                ? [{ ...historyMessage(channel.id, 101), authorId: PEER_ID }]
                : [];
            return HttpResponse.json({ messages, hasMore: false });
          }
          if (params.get('beforeSeq') === '51') {
            olderRead();
            await olderHeld;
          }
          return undefined;
        }),
      );
      feed.scrollTop = 0;
      fireEvent.scroll(feed);
      await waitFor(() => {
        expect(olderRead).toHaveBeenCalledOnce();
      });

      await act(async () => {
        await catchUpChannelMessages(queryClient, channel.id);
      });
      expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();

      await act(async () => {
        releaseOlder(undefined);
        await Promise.resolve();
      });
      // The page lands above the pinned window, which keeps its own boundary.
      await waitFor(() => {
        const data = queryClient.getQueryData<InfiniteData<{ messages: { seq: string }[] }>>(
          messagesQueryKey(channel.id),
        );
        expect(data?.pages.map((page) => page.messages[0]?.seq)).toEqual(['51', '1']);
        expect(data?.pageParams[0]).toMatchObject({ beforeSeq: '101' });
      });
      expect(await within(feed).findByText('history 50')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '1 new message' })).toBeVisible();
    } finally {
      restore();
    }
  });

  it('pins an open page that live events grew past one request in pages a refetch can read', async () => {
    const channel = await postChannel({ name: 'pinned-oversized-page' });
    serveGeneratedHistory(channel.id, 100);
    const restore = layOutFeed();
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await within(feed).findByText('history 100');

      // The older page (1..50) is held; meanwhile events 101..151 grow the open page to 101 rows.
      const { promise: olderHeld, resolve: releaseOlder } = Promise.withResolvers<undefined>();
      const olderRead = vi.fn();
      const limits: number[] = [];
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
          const params = new URL(request.url).searchParams;
          const limit = Number(params.get('limit') ?? 100);
          limits.push(limit);
          if (limit > 100) {
            return HttpResponse.json({ statusCode: 400, message: 'limit' }, { status: 400 });
          }
          const afterSeq = params.get('afterSeq');
          if (afterSeq !== null) {
            const messages =
              Number(afterSeq) < 152
                ? [{ ...historyMessage(channel.id, 152), authorId: PEER_ID }]
                : [];
            return HttpResponse.json({ messages, hasMore: false });
          }
          const beforeSeq = params.get('beforeSeq');
          if (beforeSeq === '51') {
            olderRead();
            await olderHeld;
          }
          const end = beforeSeq === null ? 152 : Number(beforeSeq) - 1;
          const start = Math.max(1, end - limit + 1);
          return HttpResponse.json({
            messages: Array.from({ length: end - start + 1 }, (_, index) =>
              historyMessage(channel.id, start + index),
            ),
            hasMore: start > 1,
          });
        }),
      );
      feed.scrollTop = 0;
      fireEvent.scroll(feed);
      await waitFor(() => {
        expect(olderRead).toHaveBeenCalledOnce();
      });
      act(() => {
        for (let seq = 101; seq <= 151; seq += 1) {
          applyMessageNewEvent(
            queryClient,
            channel.id,
            {
              message: {
                ...historyMessage(channel.id, seq),
                authorId: PEER_ID,
                deletedAt: null,
                deletedByModerator: false,
              },
            },
            CURRENT_USER_ID,
          );
        }
      });

      // A catch-up finds message 152 and pins the window.
      await act(async () => {
        await catchUpChannelMessages(queryClient, channel.id);
      });
      expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();
      await act(async () => {
        releaseOlder(undefined);
        await Promise.resolve();
      });
      type Data = InfiniteData<{ messages: { seq: string }[] }, { limit?: number } | null>;
      const readSeqs = () =>
        (queryClient.getQueryData<Data>(messagesQueryKey(channel.id))?.pages ?? [])
          .toReversed()
          .flatMap((page) => page.messages.map((message) => Number(message.seq)));
      const window = Array.from({ length: 151 }, (_, index) => index + 1);
      await waitFor(() => {
        expect(readSeqs()).toEqual(window);
      });
      const data = queryClient.getQueryData<Data>(messagesQueryKey(channel.id));
      for (const cursor of data?.pageParams ?? []) {
        expect(cursor?.limit ?? CHANNEL_MESSAGES_LIMIT).toBeLessThanOrEqual(100);
      }

      // A refetch of the pinned window (an edit conflict, say) reads the same rows again.
      limits.length = 0;
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: messagesQueryKey(channel.id) });
      });
      expect(limits.length).toBeGreaterThan(0);
      expect(Math.max(...limits)).toBeLessThanOrEqual(100);
      expect(queryClient.getQueryState(messagesQueryKey(channel.id))?.status).toBe('success');
      expect(readSeqs()).toEqual(window);
      expect(screen.getByRole('button', { name: '1 new message' })).toBeVisible();
    } finally {
      restore();
    }
  });

  it(
    'clears the new messages count when a Retry returns a pinned window to the latest',
    { timeout: 4 * HISTORY_WAIT_MS },
    async () => {
      const channel = await postChannel({ name: 'retry-from-pinned-window' });
      let ownMessage: Record<string, unknown> | undefined;
      let posts = 0;
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, () => {
          const messages: Record<string, unknown>[] = [];
          for (let seq = ownMessage ? 3 : 1; seq <= 50; seq += 1) {
            messages.push(historyMessage(channel.id, seq));
          }
          if (ownMessage) messages.push({ ...historyMessage(channel.id, 51), authorId: PEER_ID });
          if (ownMessage) messages.push(ownMessage);
          return HttpResponse.json({ messages, hasMore: ownMessage !== undefined });
        }),
        http.post(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
          const { clientMsgId, body } = (await request.json()) as {
            clientMsgId: string;
            body: string;
          };
          posts += 1;
          if (posts === 1) {
            return HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 });
          }
          ownMessage = { ...historyMessage(channel.id, 52), clientMsgId, body };
          return HttpResponse.json(ownMessage, { status: 201 });
        }),
      );
      const restore = layOutFeed();
      try {
        const user = userEvent.setup();
        const { queryClient } = renderWithApi(view(channel.id));
        const feed = await screen.findByRole('log', { name: 'Channel messages' });
        await within(feed).findByText('history 50');
        await user.type(screen.getByLabelText('Message'), 'retried');
        await user.click(screen.getByRole('button', { name: 'Send' }));
        await waitFor(() => {
          expect(within(feed).getByText('retried').closest('article')).toHaveTextContent(
            /Not sent/,
          );
        });

        // The reader scrolls up, and event 51 overflows the full page: the window is pinned.
        fireEvent.wheel(feed, { deltaY: -100 });
        feed.scrollTop = 0;
        fireEvent.scroll(feed);
        await within(feed).findByText('history 1');
        act(() => {
          applyMessageNewEvent(
            queryClient,
            channel.id,
            {
              message: {
                ...historyMessage(channel.id, 51),
                authorId: PEER_ID,
                deletedAt: null,
                deletedByModerator: false,
              },
            },
            CURRENT_USER_ID,
          );
        });
        expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();

        // Back at the end of the pinned window, the reader retries; the count stays meanwhile.
        fireEvent.wheel(feed, { deltaY: 100 });
        for (let top = 300; top < 10_000; top += 200) {
          if (within(feed).queryByRole('button', { name: 'Retry' })) break;
          feed.scrollTop = top;
          fireEvent.scroll(feed);
          await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
        }
        const retry = await within(feed).findByRole('button', { name: 'Retry' });
        expect(screen.getByRole('button', { name: '1 new message' })).toBeVisible();

        // The retried send's 201 returns the feed to the latest messages, which include message 51.
        await user.click(retry);
        // The way back mounts a fresh list more than once: the Retry resets the feed to the
        // latest page, and the 201 of message 52 leaves a gap at 51 whose catch-up resets it
        // again. A feed element found in between is unmounted later and never shows message 51,
        // so the live feed is looked up on every attempt instead of being held.
        await waitFor(
          () => {
            const latestFeed = screen.getByRole('log', { name: 'Channel messages' });
            expect(within(latestFeed).getByText('history 51')).toBeInTheDocument();
          },
          { timeout: HISTORY_WAIT_MS },
        );
        await waitFor(() => {
          expect(getNewMessagesStore(queryClient, channel.id).getState().count).toBe(0);
        });
        expect(screen.queryByRole('button', { name: /new message/ })).not.toBeInTheDocument();
      } finally {
        restore();
      }
    },
  );

  it('keeps recovering lost messages after a live message pinned the reading window', async () => {
    const channel = await postChannel({ name: 'pinned-window-recovery' });
    serveGeneratedHistory(channel.id, 50);
    const restore = layOutFeed();
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await within(feed).findByText('history 50');
      feed.scrollTop = 0;
      fireEvent.scroll(feed);
      const readingMessage = await within(feed).findByText('history 1');

      // The recovery interval is registered when the window is pinned, so the clock is faked first.
      vi.useFakeTimers({ shouldAdvanceTime: true });

      // Event 51 overflows the full page while the reader is above its end: the window is pinned.
      act(() => {
        applyMessageNewEvent(
          queryClient,
          channel.id,
          {
            message: {
              ...historyMessage(channel.id, 51),
              authorId: PEER_ID,
              deletedAt: null,
              deletedByModerator: false,
            },
          },
          CURRENT_USER_ID,
        );
      });
      expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();

      // The server stores more messages whose `message:new` never arrives, and nothing reconnects.
      let newest = 52;
      const countReads: string[] = [];
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
          const afterSeq = new URL(request.url).searchParams.get('afterSeq');
          if (afterSeq === null) return;
          countReads.push(afterSeq);
          const messages = [];
          for (let seq = Number(afterSeq) + 1; seq <= newest; seq += 1) {
            messages.push({ ...historyMessage(channel.id, seq), authorId: PEER_ID });
          }
          return HttpResponse.json({ messages, hasMore: false });
        }),
      );

      // Coming back to the tab counts the lost message.
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      expect(await screen.findByRole('button', { name: '2 new messages' })).toBeVisible();

      // Without any further focus change, the recovery interval does it too.
      newest = 53;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(FEED_RECOVERY_INTERVAL_MS);
      });
      expect(await screen.findByRole('button', { name: '3 new messages' })).toBeVisible();
      // The interval resumes after what the focus recovery already read.
      expect(countReads).toEqual(['50', '52']);
      // The open rows stay where the reader left them.
      expect(readingMessage).toBeInTheDocument();
      expect(feed.scrollTop).toBe(0);
    } finally {
      vi.useRealTimers();
      focusManager.setFocused(undefined);
      restore();
    }
  });

  /**
   * Serves the channel's messages from a mutable store keyed by `seq`, honouring `afterSeq`,
   * `beforeSeq` and `limit` like the API does: a test commits, edits or deletes rows on the server
   * without any live event reaching the client.
   */
  function serveStoredMessages(channelId: string, stored: Map<number, Record<string, unknown>>) {
    server.use(
      http.get(`*/api/channels/${channelId}/messages`, ({ request }) => {
        const params = new URL(request.url).searchParams;
        const limit = Number(params.get('limit') ?? CHANNEL_MESSAGES_LIMIT);
        const afterSeq = params.get('afterSeq');
        const beforeSeq = params.get('beforeSeq');
        const seqs = [...stored.keys()].sort((a, b) => a - b);
        if (afterSeq !== null) {
          const after = seqs.filter((seq) => seq > Number(afterSeq));
          return HttpResponse.json({
            messages: after.slice(0, limit).map((seq) => stored.get(seq)),
            hasMore: after.length > limit,
          });
        }
        const before = beforeSeq === null ? seqs : seqs.filter((seq) => seq < Number(beforeSeq));
        return HttpResponse.json({
          messages: before.slice(-limit).map((seq) => stored.get(seq)),
          hasMore: before.length > limit,
        });
      }),
    );
  }

  const peerMessage = (channelId: string, seq: number) => ({
    ...historyMessage(channelId, seq),
    authorId: PEER_ID,
    deletedAt: null,
    deletedByModerator: false,
  });

  it('shows lost edits and deletes of a pinned window on focus and on the interval, in place', async () => {
    const channel = await postChannel({ name: 'pinned-window-row-refresh' });
    const stored = new Map<number, Record<string, unknown>>(
      Array.from({ length: 50 }, (_, index) => [index + 1, historyMessage(channel.id, index + 1)]),
    );
    serveStoredMessages(channel.id, stored);
    const restore = layOutFeed();
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await within(feed).findByText('history 50');
      feed.scrollTop = 0;
      fireEvent.scroll(feed);
      const readingMessage = await within(feed).findByText('history 1');
      await within(feed).findByText('history 4');

      vi.useFakeTimers({ shouldAdvanceTime: true });
      // Event 51 overflows the full page while the reader is above its end: the window is pinned.
      stored.set(51, peerMessage(channel.id, 51));
      act(() => {
        applyMessageNewEvent(
          queryClient,
          channel.id,
          { message: peerMessage(channel.id, 51) },
          CURRENT_USER_ID,
        );
      });
      expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();
      type Data = InfiniteData<{ messages: { seq: string }[] }>;
      const readSeqs = () =>
        (queryClient.getQueryData<Data>(messagesQueryKey(channel.id))?.pages ?? [])
          .toReversed()
          .flatMap((page) => page.messages.map((message) => Number(message.seq)));
      const window = Array.from({ length: 50 }, (_, index) => index + 1);
      expect(readSeqs()).toEqual(window);

      // Message 3 is edited on the server and its `message:updated` never arrives.
      stored.set(3, {
        ...historyMessage(channel.id, 3),
        body: 'history 3 edited elsewhere',
        version: 2,
        editedAt: new Date(1_700_100_000_000).toISOString(),
      });
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      expect(await within(feed).findByText('history 3 edited elsewhere')).toBeInTheDocument();
      expect(readSeqs()).toEqual(window);

      // Message 4 is deleted, its `message:deleted` is lost too: the interval shows the tombstone.
      stored.set(4, {
        ...historyMessage(channel.id, 4),
        body: '',
        version: 2,
        deletedAt: new Date(1_700_100_000_000).toISOString(),
        deletedByModerator: false,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(FEED_RECOVERY_INTERVAL_MS);
      });
      expect(await within(feed).findByText('Message deleted')).toBeInTheDocument();
      expect(within(feed).queryByText('history 4')).not.toBeInTheDocument();

      // The window neither moved nor grew: the reader stays where they were.
      expect(readSeqs()).toEqual(window);
      expect(readingMessage).toBeInTheDocument();
      expect(feed.scrollTop).toBe(0);
      expect(screen.getByRole('button', { name: '1 new message' })).toBeVisible();
    } finally {
      vi.useRealTimers();
      focusManager.setFocused(undefined);
      restore();
    }
  });

  it('keeps the rows of a pinned window with a numbering gap when it is refetched', async () => {
    const channel = await postChannel({ name: 'pinned-window-seq-gap' });
    const stored = new Map<number, Record<string, unknown>>(
      Array.from({ length: 50 }, (_, index) => [index + 1, historyMessage(channel.id, index + 1)]),
    );
    serveStoredMessages(channel.id, stored);
    const restore = layOutFeed();
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await within(feed).findByText('history 50');

      // Event 52 arrives at the end of the full page 1..50 while 51 has not committed yet: the
      // catch-up for the gap finds nothing, so the open page is 2..50, 52.
      stored.set(52, peerMessage(channel.id, 52));
      act(() => {
        applyMessageNewEvent(
          queryClient,
          channel.id,
          { message: peerMessage(channel.id, 52) },
          CURRENT_USER_ID,
        );
      });
      type Data = InfiniteData<{ messages: { seq: string }[] }>;
      const readSeqs = () =>
        (queryClient.getQueryData<Data>(messagesQueryKey(channel.id))?.pages ?? [])
          .toReversed()
          .flatMap((page) => page.messages.map((message) => Number(message.seq)));
      const window = [...Array.from({ length: 49 }, (_, index) => index + 2), 52];
      await waitFor(() => {
        expect(readSeqs()).toEqual(window);
      });
      await waitFor(() => {
        expect(queryClient.isFetching({ queryKey: messagesQueryKey(channel.id) })).toBe(0);
      });

      // The reader scrolls up, though not far enough to load older messages; 51 commits, and
      // event 53 pins the window with 52 as its newest row.
      // Wheel first, as a person scrolls: it cancels the frame that still follows the arrival of 52.
      fireEvent.wheel(feed, { deltaY: -100 });
      feed.scrollTop = 300;
      fireEvent.scroll(feed);
      await waitFor(() => {
        expect(getNewMessagesStore(queryClient, channel.id).getState().isReadingHistory).toBe(true);
      });
      stored.set(51, peerMessage(channel.id, 51));
      stored.set(53, peerMessage(channel.id, 53));
      act(() => {
        applyMessageNewEvent(
          queryClient,
          channel.id,
          { message: peerMessage(channel.id, 53) },
          CURRENT_USER_ID,
        );
      });
      expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();
      expect(readSeqs()).toEqual(window);

      // A refetch of the pinned window (an edit conflict, say) reads 50 rows below 53, which is
      // now 3..52: row 51 would take the place of row 2. The window keeps its rows instead.
      stored.set(3, { ...historyMessage(channel.id, 3), body: 'history 3 edited', version: 2 });
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: messagesQueryKey(channel.id) });
      });
      expect(queryClient.getQueryState(messagesQueryKey(channel.id))?.status).toBe('success');
      expect(readSeqs()).toEqual(window);
      // The rows the refetch read still take the server's copy.
      const rows = (
        queryClient.getQueryData<Data>(messagesQueryKey(channel.id))?.pages ?? []
      ).flatMap((page) => page.messages) as { seq: string; body: string }[];
      expect(rows.find((message) => message.seq === '3')?.body).toBe('history 3 edited');
      expect(feed.scrollTop).toBe(300);
      // 51 is counted with 53 instead of entering the window.
      expect(await screen.findByRole('button', { name: '2 new messages' })).toBeVisible();
    } finally {
      restore();
    }
  });

  it('counts a missing message received after a newer one', async () => {
    const channel = await postChannel({ name: 'out-of-order-messages' });
    const history = Array.from({ length: 20 }, (_, index) => historyMessage(channel.id, index + 1));
    const late = { ...historyMessage(channel.id, 21), authorId: PEER_ID };
    const newest = { ...historyMessage(channel.id, 22), authorId: PEER_ID };
    serveGeneratedHistory(channel.id, 20);
    const restore = layOutFeed();
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await within(feed).findByText('history 20');
      feed.scrollTop = 100;
      fireEvent.scroll(feed);
      await within(feed).findByText('history 3');

      let messages = [...history, newest];
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, () =>
          HttpResponse.json({ messages, hasMore: false }),
        ),
      );
      const queryKey = messagesQueryKey(channel.id);
      await queryClient.refetchQueries({ queryKey });
      expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();

      messages = [...history, late, newest];
      await queryClient.refetchQueries({ queryKey });
      expect(feed.scrollTop).toBe(100);
      expect(within(feed).getByText('history 3')).toBeInTheDocument();
      expect(await screen.findByRole('button', { name: '2 new messages' })).toBeVisible();
    } finally {
      restore();
    }
  });

  it('does not count history read after a refresh replaced the live window', async () => {
    const channel = await postChannel({ name: 'replaced-live-window' });
    serveGeneratedHistory(channel.id, 20);
    const restore = layOutFeed();
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await within(feed).findByText('history 20');

      // The reader is at the end when a refresh finds a much newer live page.
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
          const beforeSeq = new URL(request.url).searchParams.get('beforeSeq');
          const end = beforeSeq === null ? 149 : Number(beforeSeq) - 1;
          const start = Math.max(1, end - CHANNEL_MESSAGES_LIMIT + 1);
          return HttpResponse.json({
            messages: Array.from({ length: end - start + 1 }, (_, index) => ({
              ...historyMessage(channel.id, start + index),
              authorId: PEER_ID,
            })),
            hasMore: start > 1,
          });
        }),
      );
      const queryKey = messagesQueryKey(channel.id);
      await act(async () => {
        await queryClient.refetchQueries({ queryKey });
      });
      expect(await within(feed).findByText('history 149')).toBeInTheDocument();

      // The kept reading position can land at the end in jsdom and clear the count: record it.
      const counts: number[] = [];
      const unsubscribe = getNewMessagesStore(queryClient, channel.id).subscribe(({ count }) => {
        counts.push(count);
      });
      fireEvent.wheel(feed, { deltaY: -100 });
      feed.scrollTop = 0;
      fireEvent.scroll(feed);
      await waitFor(
        () => {
          expect(queryClient.getQueryData<InfiniteData<unknown>>(queryKey)?.pages).toHaveLength(2);
        },
        { timeout: HISTORY_WAIT_MS },
      );
      expect(await within(feed).findByText('history 99')).toBeInTheDocument();
      unsubscribe();
      expect(counts.filter((count) => count > 0)).toEqual([]);
    } finally {
      restore();
    }
  });

  it('counts a message the catch-up found after the reader moved into history', async () => {
    const channel = await postChannel({ name: 'catch-up-into-history' });
    serveGeneratedHistory(channel.id, 600);
    const restore = layOutFeed();
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await within(feed).findByText('history 600');

      const missed = {
        ...historyMessage(channel.id, 601),
        authorId: PEER_ID,
        deletedAt: null,
        deletedByModerator: false,
      };
      const live = {
        ...historyMessage(channel.id, 602),
        authorId: PEER_ID,
        deletedAt: null,
        deletedByModerator: false,
      };
      const { promise: answerHeld, resolve: releaseAnswer } = Promise.withResolvers<undefined>();
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
          const afterSeq = new URL(request.url).searchParams.get('afterSeq');
          if (afterSeq === null) return;
          if (afterSeq === '600') await answerHeld;
          const messages = [missed, live].filter(({ seq }) => Number(seq) > Number(afterSeq));
          return HttpResponse.json({ messages, hasMore: false });
        }),
      );

      // The catch-up asks for what came after 600; its answer is late.
      let catchingUp: Promise<void> | undefined;
      act(() => {
        catchingUp = catchUpChannelMessages(queryClient, channel.id);
      });
      // A live message overtakes it while the reader is at the end, then the reader scrolls up.
      act(() => {
        applyMessageNewEvent(queryClient, channel.id, { message: live }, CURRENT_USER_ID);
      });
      expect(await within(feed).findByText('history 602')).toBeInTheDocument();
      await enterHistoryView(channel.id, feed, queryClient);

      await act(async () => {
        releaseAnswer(undefined);
        await catchingUp;
      });

      // 601 never reached the live view; 602 did.
      expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();
      act(() => {
        applyMessageNewEvent(queryClient, channel.id, { message: missed }, CURRENT_USER_ID);
      });
      expect(screen.getByRole('button', { name: '1 new message' })).toBeVisible();
    } finally {
      restore();
    }
  }, 20_000);

  it('hides the new messages button once the reader scrolls to the end', async () => {
    const channel = await postChannel({ name: 'scroll-down' });
    serveGeneratedHistory(channel.id, 20);
    const restore = layOutFeed();
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const list = await screen.findByRole('log', { name: 'Channel messages' });
      await within(list).findByText('history 20');
      list.scrollTop = 0;
      fireEvent.scroll(list);
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, () =>
          HttpResponse.json({
            messages: Array.from({ length: 21 }, (_, index) => ({
              ...historyMessage(channel.id, index + 1),
              authorId: PEER_ID,
            })),
            hasMore: false,
          }),
        ),
      );
      await queryClient.refetchQueries({ queryKey: messagesQueryKey(channel.id) });
      expect(await screen.findByRole('button', { name: '1 new message' })).toBeInTheDocument();

      list.scrollTop = 690;
      fireEvent.scroll(list);

      await waitFor(() => {
        expect(screen.queryByRole('button', { name: '1 new message' })).not.toBeInTheDocument();
      });
    } finally {
      restore();
    }
  });

  it('opens at the newest message when an initial load succeeds on retry', async () => {
    const channel = await postChannel({ name: 'after-error' });
    for (let i = 1; i <= 20; i += 1) await postMessage(channel.id, `old ${String(i)}`);
    await postMessage(channel.id, 'kept');
    server.use(
      http.get(
        `*/api/channels/${channel.id}/messages`,
        () => HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
        { once: true },
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    const list = await screen.findByRole('log', { name: 'Channel messages' });
    expect(await within(list).findByText('kept')).toBeInTheDocument();
    expect(within(list).queryByText('old 1')).not.toBeInTheDocument();
  });

  it('preserves the feed on a background history error and resumes a deferred prepend', async () => {
    const channel = await postChannel({ name: 'deferred-history' });
    for (let i = 1; i <= 101; i += 1) await postMessage(channel.id, `old ${String(i)}`);
    const restore = layOutFeed();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await within(feed).findByText('old 101');
      feed.scrollTop = 0;
      fireEvent.scroll(feed);
      await waitFor(() => {
        expect(
          queryClient.getQueryData<InfiniteData<unknown>>(messagesQueryKey(channel.id))?.pages,
        ).toHaveLength(2);
      });

      const backgroundHistoryRead = vi.fn();
      const deferredRead = vi.fn();
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
          const cursor = new URL(request.url).searchParams.get('beforeSeq');
          if (cursor === '52') {
            backgroundHistoryRead();
            await gate;
            return HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 });
          }
          if (cursor === '2') deferredRead();
        }),
      );
      const refresh = queryClient.refetchQueries({ queryKey: messagesQueryKey(channel.id) });
      await waitFor(() => {
        expect(backgroundHistoryRead).toHaveBeenCalledOnce();
      });
      feed.scrollTop = 0;
      fireEvent.scroll(feed);
      expect(deferredRead).not.toHaveBeenCalled();

      release();
      await refresh;
      await waitFor(() => {
        expect(deferredRead).toHaveBeenCalledOnce();
      });
      expect(screen.getByRole('log', { name: 'Channel messages' })).toBe(feed);
      expect(await within(feed).findByText('old 1')).toBeInTheDocument();
      expect(within(feed).getByText('old 2')).toBeInTheDocument();
    } finally {
      release();
      restore();
    }
  });

  it('offers a button for history when the newest page fits the viewport', async () => {
    const channel = await postChannel({ name: 'short-feed' });
    for (let i = 1; i <= 52; i += 1) await postMessage(channel.id, `old ${String(i)}`);
    const historyRead = vi.fn();
    server.use(
      http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
        const beforeSeq = new URL(request.url).searchParams.get('beforeSeq');
        if (beforeSeq !== null) historyRead(beforeSeq);
      }),
    );
    const restore = layOutFeed();
    // Fifty 60 px rows in a viewport taller than all of them: the feed cannot scroll.
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(5000);
    try {
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await within(feed).findByText('old 52');

      await user.click(await screen.findByRole('button', { name: 'Load earlier messages' }));

      await waitFor(() => {
        expect(historyRead).toHaveBeenCalledExactlyOnceWith('3');
      });
      await waitFor(() => {
        expect(
          queryClient
            .getQueryData<InfiniteData<{ messages: unknown[] }>>(messagesQueryKey(channel.id))
            ?.pages.flatMap((page) => page.messages),
        ).toHaveLength(52);
      });
      await waitFor(() => {
        expect(
          screen.queryByRole('button', { name: 'Load earlier messages' }),
        ).not.toBeInTheDocument();
      });
    } finally {
      restore();
    }
  });

  /** Tab to a row; the feed brings it into view, which leaves its offset at `top`. */
  function focusRow(feed: HTMLElement, top: number) {
    const row = feed.querySelector<HTMLElement>('article')!;
    row.scrollIntoView = () => {
      feed.scrollTop = top;
    };
    fireEvent.focus(row);
  }

  it.each<[string, number, (feed: HTMLElement, growAbove: () => void) => void, number]>([
    [
      'stops restoring the reading position once the reader scrolls',
      0,
      (feed) => {
        fireEvent.wheel(feed, { deltaY: 100 });
        feed.scrollTop = 250;
        fireEvent.scroll(feed);
      },
      250,
    ],
    [
      'stops restoring the reading position once the focus moves the feed up',
      500,
      (feed) => {
        focusRow(feed, 450);
      },
      450,
    ],
    [
      'stops restoring the reading position once the focus moves the feed down',
      500,
      (feed) => {
        focusRow(feed, 550);
      },
      550,
    ],
    [
      'goes on restoring the reading position after a focus in place',
      500,
      (feed) => {
        focusRow(feed, 500);
      },
      600,
    ],
    [
      'goes on restoring the reading position after a focus right after its own step',
      500,
      (feed, growAbove) => {
        // The list renders nothing new for this one, so only the step itself tells of the offset.
        growAbove();
        expect(feed.scrollTop).toBe(600);
        focusRow(feed, 600);
      },
      700,
    ],
  ])('%s after a prepend', async (_, older, byReader, expected) => {
    const channel = await postChannel({ name: `after-prepend-${String(expected)}` });
    for (let i = 1; i <= 51; i += 1) await postMessage(channel.id, `old ${String(i)}`);
    const restore = layOutFeed();
    let scroller: HTMLElement | undefined;
    /** The height of the rows that came above, as far as they are measured. */
    let above = 0;
    const originalRect = Element.prototype.getBoundingClientRect;
    // The feed is the 300 px window of `layOutFeed`; every row sits 100 px below its top, moved by
    // the feed's own scroll position, so the reader has a row on screen to keep.
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      if (scroller && this === scroller)
        return DOMRect.fromRect({ x: 0, y: 0, width: 100, height: 300 });
      if (!(this instanceof HTMLElement) || !this.dataset.messageSeq || !scroller) {
        return originalRect.call(this);
      }
      const top = 100 + above - scroller.scrollTop;
      return DOMRect.fromRect({ x: 0, y: top, width: 100, height: 60 });
    });
    let lookups: MockInstance<Element['querySelector']> | undefined;
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    // Frames run only when the test says so, from the history load on.
    const holdFrames = () => [
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        nextFrame += 1;
        frames.set(nextFrame, callback);
        return nextFrame;
      }),
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
        frames.delete(id);
      }),
    ];
    let heldFrames: { mockRestore: () => void }[] = [];
    const flushFrame = () => {
      const pending = [...frames.values()];
      frames.clear();
      act(() => {
        for (const callback of pending) callback(performance.now());
      });
    };
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      scroller = feed;
      await within(feed).findByText('old 51');
      // Near the top, but not yet close enough to read history: the oldest rows are rendered.
      feed.scrollTop = 130;
      fireEvent.scroll(feed);
      await within(feed).findByText('old 2');
      heldFrames = holdFrames();
      feed.scrollTop = 0;
      fireEvent.scroll(feed);
      await waitFor(() => {
        expect(
          queryClient.getQueryData<InfiniteData<unknown>>(messagesQueryKey(channel.id))?.pages,
        ).toHaveLength(2);
      });

      // The restore starts: it looks its anchor row up by seq.
      above = older;
      lookups = vi.spyOn(Element.prototype, 'querySelector');
      flushFrame();
      expect(
        lookups.mock.calls.some(([selector]) => selector.startsWith('[data-message-seq=')),
      ).toBe(true);
      expect(feed.scrollTop).toBe(older);
      // The reader does something while the rows are still being measured.
      byReader(feed, () => {
        above += 100;
        flushFrame();
      });
      above += 100;
      for (let frame = 0; frame < 6; frame += 1) flushFrame();

      expect(feed.scrollTop).toBe(expected);
    } finally {
      lookups?.mockRestore();
      for (const spy of heldFrames) spy.mockRestore();
      rect.mockRestore();
      restore();
    }
  });

  it('keeps the last on-screen position read while an older page loads', async () => {
    const channel = await postChannel({ name: 'track-while-loading' });
    for (let i = 1; i <= 51; i += 1) await postMessage(channel.id, `old ${String(i)}`);
    let releasePage = () => {};
    const gate = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    server.use(
      http.get(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
        if (new URL(request.url).searchParams.get('beforeSeq') === null) return undefined;
        await gate;
        return undefined;
      }),
    );
    const restore = layOutFeed();
    let scroller: HTMLElement | undefined;
    // Moves the rendered rows without a scroll, as a list does when it renders a new range late.
    let shift = 0;
    const originalRect = Element.prototype.getBoundingClientRect;
    // The feed is the 300 px window of `layOutFeed`; the rendered rows stack 60 px apart from its
    // top, moved by the feed's own scroll position.
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      if (scroller && this === scroller) {
        return DOMRect.fromRect({ x: 0, y: 0, width: 100, height: 300 });
      }
      if (!(this instanceof HTMLElement) || !this.dataset.messageSeq || !scroller) {
        return originalRect.call(this);
      }
      const index = [...scroller.querySelectorAll('[data-message-seq]')].indexOf(this);
      const top = shift + index * 60 - scroller.scrollTop;
      return DOMRect.fromRect({ x: 0, y: top, width: 100, height: 60 });
    });
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    // Frames run only when the test says so, from the history load on.
    const holdFrames = () => [
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        nextFrame += 1;
        frames.set(nextFrame, callback);
        return nextFrame;
      }),
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
        frames.delete(id);
      }),
    ];
    let heldFrames: { mockRestore: () => void }[] = [];
    const flushFrame = () => {
      const pending = [...frames.values()];
      frames.clear();
      act(() => {
        for (const callback of pending) callback(performance.now());
      });
    };
    const seqAt = (index: number) =>
      scroller?.querySelectorAll<HTMLElement>('[data-message-seq]')[index]?.dataset.messageSeq;
    let lookups: MockInstance<Element['querySelector']> | undefined;
    try {
      const { queryClient } = renderWithApi(view(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      scroller = feed;
      await within(feed).findByText('old 51');
      // Near the top, but not yet close enough to read history: the oldest rows are rendered.
      feed.scrollTop = 130;
      fireEvent.scroll(feed);
      await within(feed).findByText('old 2');
      heldFrames = holdFrames();
      feed.scrollTop = 0;
      fireEvent.scroll(feed);
      await waitFor(() => {
        expect(queryClient.getQueryState(messagesQueryKey(channel.id))?.fetchStatus).toBe(
          'fetching',
        );
      });
      await waitFor(() => {
        expect(screen.getByRole('status', { name: 'Loading older messages' })).toBeInTheDocument();
      });

      // The feed moves with no scroll event: the second row is now the first one on screen.
      feed.scrollTop = 90;
      flushFrame();
      const kept = seqAt(1);
      expect(kept).toBeDefined();
      // The rows of a new range are not rendered yet: none is on screen, so nothing is read.
      shift = 1000;
      flushFrame();
      shift = 0;

      lookups = vi.spyOn(Element.prototype, 'querySelector');
      releasePage();
      await waitFor(() => {
        expect(
          queryClient.getQueryData<InfiniteData<unknown>>(messagesQueryKey(channel.id))?.pages,
        ).toHaveLength(2);
      });
      for (let frame = 0; frame < 6; frame += 1) flushFrame();

      const anchorLookups = lookups.mock.calls
        .map(([selector]) => selector)
        .filter((selector) => selector.startsWith('[data-message-seq='));
      expect(anchorLookups).toContain(`[data-message-seq="${String(kept)}"]`);
      expect(new Set(anchorLookups).size).toBe(1);
      // The kept row is back where the reader saw it: 30 px above the top of the feed.
      const row = feed.querySelector<HTMLElement>(`[data-message-seq="${String(kept)}"]`);
      expect(row?.getBoundingClientRect().top).toBe(-30);
    } finally {
      lookups?.mockRestore();
      for (const spy of heldFrames) spy.mockRestore();
      releasePage();
      rect.mockRestore();
      restore();
    }
  });

  it('never applies the reading position of the previous channel to the next one', async () => {
    const next = await postChannel({ name: 'switched-to' });
    for (let i = 1; i <= 50; i += 1) await postMessage(next.id, `next ${String(i)}`);
    const previous = await postChannel({ name: 'switched-from' });
    for (let i = 1; i <= 52; i += 1) await postMessage(previous.id, `previous ${String(i)}`);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const historyRead = vi.fn();
    server.use(
      http.get(`*/api/channels/${previous.id}/messages`, async ({ request }) => {
        if (new URL(request.url).searchParams.get('beforeSeq') === null) return undefined;
        historyRead();
        await gate;
        return undefined;
      }),
    );
    const restore = layOutFeed();
    const originalRect = Element.prototype.getBoundingClientRect;
    // Each feed is the 300 px window of `layOutFeed`; rows sit 100 px below its top, so the reader
    // has a row on screen whose position is kept.
    let rowsReadOnScreen = 0;
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      if (this instanceof HTMLElement && this.getAttribute('role') === 'log') {
        return DOMRect.fromRect({ x: 0, y: 0, width: 100, height: 300 });
      }
      const feed = this.closest<HTMLElement>('[role="log"]');
      if (!(this instanceof HTMLElement) || !this.dataset.messageSeq || !feed) {
        return originalRect.call(this);
      }
      const top = 100 - feed.scrollTop;
      if (top + 60 > 0 && top < 300) rowsReadOnScreen += 1;
      return DOMRect.fromRect({ x: 0, y: top, width: 100, height: 60 });
    });
    let lookups: MockInstance<Element['querySelector']> | undefined;
    try {
      const { rerender } = renderWithApi(view(next.id));
      await within(await screen.findByRole('log', { name: 'Channel messages' })).findByText(
        'next 50',
      );

      rerender(view(previous.id));
      const before = await screen.findByRole('log', { name: 'Channel messages' });
      await within(before).findByText('previous 52');
      // The older page of this channel is still loading when the reader switches back.
      before.scrollTop = 0;
      fireEvent.scroll(before);
      await waitFor(() => {
        expect(historyRead).toHaveBeenCalledOnce();
      });
      // The previous channel did record a position: a row on screen was read for it.
      expect(rowsReadOnScreen).toBeGreaterThan(0);

      // Restoring a position looks its anchor row up by seq; seq 44 also exists in the next channel.
      lookups = vi.spyOn(Element.prototype, 'querySelector');
      rerender(view(next.id));
      const after = await screen.findByRole('log', { name: 'Channel messages' });
      await within(after).findByText('next 50');
      await new Promise((resolve) => setTimeout(resolve, 200));
      const anchorLookups = lookups.mock.calls.filter(([selector]) =>
        selector.startsWith('[data-message-seq='),
      );

      expect(anchorLookups).toEqual([]);
    } finally {
      lookups?.mockRestore();
      release();
      rect.mockRestore();
      restore();
    }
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

    const list = await screen.findByRole('log', { name: 'Channel messages' });
    await waitFor(async () => {
      const row = await within(list).findByText('hi');
      const article = row.closest('article');
      expect(article).not.toBeNull();
      expect(article).toHaveTextContent('You cannot send messages to this channel.');
      expect(within(article!).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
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

    const chip = await screen.findByText('Archived');
    // In the workspace line, out of the buttons' row, and no taller than the line (UL-836).
    expect(chip.parentElement).toContainElement(screen.getByText(/^In workspace/));
    expect(chip.parentElement).not.toContainElement(screen.getByRole('heading', { level: 1 }));
    expect(chip).toHaveClass('-my-1');
    expect(screen.getByLabelText('Message')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('follows a rename and an archive announced by channel:updated (UL-465)', async () => {
    const channel = await postChannel({ name: 'live-update' });
    let patched = false;
    server.use(
      http.get(`*/api/workspaces/${SLUG}/channels/${channel.id}`, () =>
        HttpResponse.json({
          id: channel.id,
          name: patched ? 'renamed-live' : 'live-update',
          description: patched ? 'New description' : '',
          type: 'PUBLIC',
          archivedAt: patched ? '2026-12-05T12:00:00.000Z' : null,
          canManageChannel: false,
        }),
      ),
    );
    const listeners = new Map<string, (payload?: unknown) => void>();
    const socket = {
      on: (event: string, listener: (payload?: unknown) => void) => listeners.set(event, listener),
      off: (event: string) => listeners.delete(event),
    } as unknown as Pick<AppSocket, 'on' | 'off'>;
    const { queryClient } = renderWithApi(view(channel.id));
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);
    try {
      expect(await screen.findByRole('heading', { name: 'live-update' })).toBeInTheDocument();
      expect(screen.getByLabelText('Message')).toBeEnabled();

      // The channel was renamed, described and archived elsewhere: announced after the commit.
      patched = true;
      act(() => {
        listeners.get(CHANNEL_UPDATED_EVENT)?.({ workspaceSlug: SLUG, channelId: channel.id });
      });

      expect(await screen.findByRole('heading', { name: 'renamed-live' })).toBeInTheDocument();
      expect(await screen.findByText('New description')).toBeInTheDocument();
      expect(await screen.findByText('Archived')).toBeInTheDocument();
      expect(screen.getByLabelText('Message')).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    } finally {
      unsubscribe();
    }
  });

  it('refetches the channel on 403 message.send_forbidden and disables the composer (UL-465)', async () => {
    const channel = await postChannel({ name: 'send-forbidden' });
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, () =>
        HttpResponse.json(
          { statusCode: 403, code: 'message.send_forbidden', message: 'Forbidden' },
          { status: 403 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    const input = await screen.findByLabelText('Message');
    expect(input).toBeEnabled();
    await user.type(input, 'Too late');
    // The channel was archived between the page load and this send — its channel:updated never
    // arrived — so the api answers 403.
    await fetch(`http://api.example.invalid/api/workspaces/${SLUG}/channels/${channel.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    });
    await user.click(screen.getByRole('button', { name: 'Send' }));

    // The send is marked failed, and the refetched detail turns the composer off.
    const list = await screen.findByRole('log', { name: 'Channel messages' });
    await within(list).findByText('Too late');
    await waitFor(() => {
      expect(input).toBeDisabled();
    });
    expect(await screen.findByText('Archived')).toBeInTheDocument();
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
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'More channel actions' }));
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toBeInTheDocument();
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
    await userEvent.setup().click(screen.getByRole('button', { name: 'More channel actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Settings' })).not.toBeInTheDocument();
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
    await userEvent.setup().click(screen.getByRole('button', { name: 'More channel actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Settings' })).not.toBeInTheDocument();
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

  describe('feed without loaded messages (UL-479)', () => {
    it('shows a visible spinner and the loading text while the first load is in flight', async () => {
      const channel = await postChannel({ name: 'first-load' });
      await postMessage(channel.id, 'stored');
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, async () => {
          await gate;
          return undefined;
        }),
      );
      renderWithApi(view(channel.id));

      const feedStatus = await screen.findByRole('status', { name: 'Message feed status' });
      expect(feedStatus).toHaveTextContent('Loading messages');
      const loading = screen
        .getAllByText('Loading messages')
        .find((element) => element !== feedStatus);
      expect(loading?.parentElement?.querySelector('[data-slot="spinner"]')).not.toBeNull();

      release();
      expect(await screen.findByText('stored')).toBeInTheDocument();
    });

    it('shows the error with Retry after a network failure, in Russian', async () => {
      const channel = await postChannel({ name: 'net-fail' });
      await postMessage(channel.id, 'stored');
      // A catch-up invalidation right after mount refetches once, so the failure must hold.
      let failing = true;
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, () =>
          failing ? HttpResponse.error() : undefined,
        ),
      );
      const user = userEvent.setup();
      renderWithApi(view(channel.id), { locale: 'ru' });

      // The error state may swap with a loading state while the catch-up refetch runs: wait until
      // it is the settled screen before clicking.
      await waitFor(() => {
        expect(screen.getByRole('status', { name: 'Статус ленты сообщений' })).toHaveTextContent(
          'Не удалось загрузить сообщения.',
        );
        expect(screen.getByRole('button', { name: 'Повторить' })).toBeEnabled();
      });
      failing = false;
      await user.click(screen.getByRole('button', { name: 'Повторить' }));
      expect(await screen.findByText('stored')).toBeInTheDocument();
    });

    it('treats a first load paused by going offline as a failure, and resumes by itself online', async () => {
      const channel = await postChannel({ name: 'offline-first' });
      await postMessage(channel.id, 'stored');
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let gets = 0;
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, async () => {
          gets += 1;
          if (gets > 1) return undefined;
          await gate;
          return HttpResponse.error();
        }),
      );
      try {
        renderWithApi(view(channel.id), { queryClient: createQueryClient() });
        // The feed status region is mounted (and filled) before the state changes, so screen
        // readers announce the switch to the failure.
        const feedStatus = await screen.findByRole('status', { name: 'Message feed status' });
        await waitFor(() => {
          expect(feedStatus).toHaveTextContent('Loading messages');
        });

        onlineManager.setOnline(false);
        release();

        await waitFor(
          () => {
            expect(feedStatus).toHaveTextContent(
              "Couldn't load messages. You're offline. Messages will load when the connection is back.",
            );
          },
          { timeout: 3000 },
        );
        expect(screen.getByRole('status', { name: 'Message feed status' })).toBe(feedStatus);
        expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
        expect(screen.queryByText('Loading messages')).not.toBeInTheDocument();

        act(() => {
          onlineManager.setOnline(true);
        });
        expect(await screen.findByText('stored')).toBeInTheDocument();
      } finally {
        onlineManager.setOnline(true);
      }
    });

    it('shows the first-load indicator above outgoing rows while history is pending', async () => {
      const channel = await postChannel({ name: 'outgoing-pending' });
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, async () => {
          // Every read waits: the send's own refetch must not fill the feed before the assertion.
          await gate;
          return undefined;
        }),
      );
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      await user.type(await screen.findByLabelText('Message'), 'early');
      await user.click(screen.getByRole('button', { name: 'Send' }));

      const list = await screen.findByRole('log', { name: 'Channel messages' });
      expect(await within(list).findByText('early')).toBeInTheDocument();
      expect(screen.getByRole('status', { name: 'Message feed status' })).toHaveTextContent(
        'Loading messages',
      );
      release();
    });

    it('offers Retry above outgoing rows when the first load failed', async () => {
      const channel = await postChannel({ name: 'outgoing-failed' });
      await postMessage(channel.id, 'stored');
      let failing = true;
      let releasePost = () => {};
      const postGate = new Promise<void>((resolve) => {
        releasePost = resolve;
      });
      let releaseRetry = () => {};
      const retryGate = new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, async () => {
          if (failing) return HttpResponse.error();
          await retryGate;
          return undefined;
        }),
        http.post(`*/api/channels/${channel.id}/messages`, async () => {
          await postGate;
          return undefined;
        }),
      );
      const user = userEvent.setup();
      try {
        renderWithApi(view(channel.id));

        await user.type(await screen.findByLabelText('Message'), 'mine');
        await user.click(screen.getByRole('button', { name: 'Send' }));

        const list = await screen.findByRole('log', { name: 'Channel messages' });
        expect(await within(list).findByText('mine')).toBeInTheDocument();
        await waitFor(() => {
          expect(screen.getByRole('button', { name: 'Retry loading messages' })).toBeEnabled();
        });
        failing = false;
        const retry = screen.getByRole('button', { name: 'Retry loading messages' });
        await user.click(retry);
        // While the retry is in flight the button stays mounted (busy), so it keeps the focus.
        await waitFor(() => {
          expect(retry).toHaveAttribute('aria-busy', 'true');
        });
        expect(retry).toBeInTheDocument();
        expect(retry).toHaveFocus();
        releaseRetry();
        // The list remounts when the history arrives (its key follows the pending state): look
        // the log up again rather than searching the node captured before the retry.
        await waitFor(() => {
          expect(
            within(screen.getByRole('log', { name: 'Channel messages' })).getByText('stored'),
          ).toBeInTheDocument();
        });
      } finally {
        releaseRetry();
        releasePost();
      }
    });
  });

  describe('editing messages', () => {
    // The feed scrolls a focused row (the editor's autofocused textarea) into view; jsdom has no
    // `scrollIntoView`.
    beforeEach(() => {
      Element.prototype.scrollIntoView = vi.fn();
      return () => {
        // @ts-expect-error -- restore jsdom's original shape, which lacks the method.
        delete Element.prototype.scrollIntoView;
      };
    });

    // Virtuoso keeps its rows `visibility: hidden` under jsdom, which leaves them without an
    // accessible name: buttons inside the feed are found by their label or text instead.
    function queryFeedButton(name: string, container: HTMLElement = document.body) {
      return (
        [...container.querySelectorAll('button')].find(
          (button) => (button.getAttribute('aria-label') ?? button.textContent.trim()) === name,
        ) ?? null
      );
    }

    function feedButton(name: string, container?: HTMLElement) {
      const button = queryFeedButton(name, container);
      if (!button) throw new Error(`No button "${name}" in the feed`);
      return button;
    }

    function latestRegion() {
      const region = document.querySelector<HTMLElement>(
        'section[aria-label="Latest saved version"]',
      );
      if (!region) throw new Error('No "Latest saved version" region');
      return region;
    }

    const findLatestRegion = () => waitFor(latestRegion);
    async function createOwnMessage(channelId: string, body: string) {
      const response = await fetch(
        `http://api.example.invalid/api/channels/${channelId}/messages`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientMsgId: uuidv7(), body }),
        },
      );
      if (!response.ok) throw new Error('createOwnMessage failed');
      return (await response.json()) as { id: string; version: number; body: string };
    }

    /** Makes the next feed read answer 404: the feed shows its error state, unmounting the list. */
    async function failNextFeedRead(
      channelId: string,
      queryClient: ReturnType<typeof renderWithApi>['queryClient'],
    ) {
      server.use(
        http.get(
          `*/api/channels/${channelId}/messages`,
          () =>
            HttpResponse.json(
              { statusCode: 404, code: 'channel.not_found', message: 'no', error: 'Not Found' },
              { status: 404 },
            ),
          { once: true },
        ),
      );
      await act(() =>
        queryClient
          .refetchQueries({ queryKey: messagesQueryKey(channelId) })
          .catch(() => undefined),
      );
      expect(
        await screen.findByText("Couldn't load messages.", { ignore: '[role="status"]' }),
      ).toBeInTheDocument();
    }

    it('offers Edit on an own message and hides it on a message from someone else to a member', async () => {
      // A plain workspace member: channel managers may also delete others' messages (UL-478).
      ensureSessionHandlers();
      sessionStore.setState({ accessToken: 'msw-member-token' });
      const channel = await postChannel({ name: 'own-edit' });
      await createOwnMessage(channel.id, 'mine');
      // Seed a message from another author by reloading the mock state from localStorage.
      const messagesKey = 'api-mocks.messages';
      const before = localStorage.getItem(messagesKey);
      const rostersKey = 'api-mocks.channel-rosters';
      const rostersBefore = localStorage.getItem(rostersKey);
      let seededOther: { id: string; body: string; authorId: string } | undefined;
      try {
        const map = new Map<string, unknown>(JSON.parse(before ?? '[]') as [string, unknown][]);
        const list =
          (map.get(channel.id) as { id: string; authorId: string; body: string }[] | undefined) ??
          [];
        const own = list.find((item) => item.authorId === CURRENT_USER_ID);
        if (own) {
          seededOther = {
            ...own,
            id: uuidv7(),
            authorId: '00000000-0000-7000-8000-000000000009',
            body: 'theirs',
          };
          list.push(seededOther);
        }
        localStorage.setItem(messagesKey, JSON.stringify([...map.entries()]));
        // A plain member of the channel too: its creator would be its admin (UL-478).
        localStorage.setItem(
          rostersKey,
          JSON.stringify([
            [channel.id, [{ userId: CURRENT_USER_ID, name: 'Ada', role: 'MEMBER' }]],
          ]),
        );
        server.resetHandlers(...createApiHandlers());

        renderWithApi(view(channel.id));
        const items = await screen.findAllByRole('article');
        expect(items).toHaveLength(2);

        const ownItem = screen.getByText('mine').closest('article')!;
        await userEvent.click(feedButton('Message actions', ownItem));
        expect(screen.getByRole('menuitem', { name: 'Edit' })).toBeInTheDocument();

        // UL-283: the actions menu itself stays on any readable message — «Create task»
        // applies to others' messages too; only Edit must be missing there. The open menu
        // swallows outside clicks, so close it before opening the other message's one.
        await userEvent.keyboard('{Escape}');
        const otherItem = screen.getByText(seededOther!.body).closest('article')!;
        await userEvent.click(feedButton('Message actions', otherItem));
        expect(screen.queryByRole('menuitem', { name: 'Edit' })).not.toBeInTheDocument();
        expect(screen.getByRole('menuitem', { name: 'Create task' })).toBeInTheDocument();
      } finally {
        if (before === null) localStorage.removeItem(messagesKey);
        else localStorage.setItem(messagesKey, before);
        if (rostersBefore === null) localStorage.removeItem(rostersKey);
        else localStorage.setItem(rostersKey, rostersBefore);
        server.resetHandlers(...createApiHandlers());
      }
    });

    it('opens the create-task dialog from the message menu, prefilled with the message text', async () => {
      const channel = await postChannel({ name: 'task-action' });
      await createOwnMessage(channel.id, 'login fails on mobile');
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const item = (await screen.findByText('login fails on mobile')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Create task' }));

      expect(await screen.findByRole('dialog', { name: 'Task from message' })).toBeInTheDocument();
      expect(screen.getByLabelText(/^Title/)).toHaveValue('login fails on mobile');
      expect(screen.getByLabelText(/^Description/)).toHaveValue('login fails on mobile');
    });

    it('names the project that will read a decision from a private channel (UL-378)', async () => {
      const channel = await postChannel({ name: 'decision-action', type: 'PRIVATE' });
      await createOwnMessage(channel.id, 'we take PostgreSQL');
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(view(channel.id));
      const item = (await screen.findByText('we take PostgreSQL')).closest('article')!;
      act(() => {
        queryClient.setQueryData(projectKeys.list(SLUG), [
          { id: 'p1', key: 'WEB', name: 'Website', description: '', canCreateChannel: true },
        ]);
      });
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Save as decision' }));

      expect(await screen.findByLabelText(/^Context and reasons/)).toHaveAccessibleDescription(
        /everyone in project Website will see this text/,
      );
    });

    it('opens the editor with the original text and cancels without sending', async () => {
      const channel = await postChannel({ name: 'cancel-edit' });
      await createOwnMessage(channel.id, 'original');
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const item = (await screen.findByText('original')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));

      const editor = screen.getByLabelText('Edit message');
      expect(editor).toHaveValue('original');
      await user.type(editor, ' changed');
      await user.click(feedButton('Cancel'));

      expect(screen.queryByLabelText('Edit message')).not.toBeInTheDocument();
      expect(screen.getByText('original')).toBeInTheDocument();
    });

    it('saves the edit, shows the new text and the edited mark, and persists after remount', async () => {
      const channel = await postChannel({ name: 'save-edit' });
      await createOwnMessage(channel.id, 'before');
      const user = userEvent.setup();
      const first = renderWithApi(view(channel.id));

      const item = (await screen.findByText('before')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      const editor = screen.getByLabelText('Edit message');
      await user.clear(editor);
      await user.type(editor, '**after**');
      await user.click(feedButton('Save'));

      const list = await screen.findByRole('log', { name: 'Channel messages' });
      expect((await within(list).findByText('after')).tagName).toBe('STRONG');
      expect(screen.getByText('edited')).toBeInTheDocument();

      first.unmount();
      renderWithApi(view(channel.id));
      expect(
        (
          await within(await screen.findByRole('log', { name: 'Channel messages' })).findByText(
            'after',
          )
        ).tagName,
      ).toBe('STRONG');
      expect(screen.getByText('edited')).toBeInTheDocument();
    });

    it('shows a 409 error and keeps the typed text', async () => {
      const channel = await postChannel({ name: 'conflict-edit' });
      const message = await createOwnMessage(channel.id, 'before');
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const item = (await screen.findByText('before')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      const editor = screen.getByLabelText('Edit message');
      await user.clear(editor);
      await user.type(editor, 'new');

      server.use(
        http.patch(`*/api/channels/${channel.id}/messages/${message.id}`, () =>
          HttpResponse.json(
            {
              statusCode: 409,
              code: 'message.version_conflict',
              message: 'Conflict',
              error: 'Conflict',
            },
            { status: 409 },
          ),
        ),
      );
      await user.click(feedButton('Save'));

      expect(await screen.findByRole('alert', { hidden: true })).toHaveTextContent(
        'The message was edited elsewhere. Review it and try again.',
      );
      expect(screen.getByLabelText('Edit message')).toHaveValue('new');
    });

    it('keeps the typed text when the message leaves the page and through a feed error', async () => {
      const channel = await postChannel({ name: 'remount-edit' });
      const message = await createOwnMessage(channel.id, 'before');
      await createOwnMessage(channel.id, 'later');
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(view(channel.id));

      const item = (await screen.findByText('before')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      const editor = screen.getByLabelText('Edit message');
      await user.clear(editor);
      await user.type(editor, 'draft text');

      // A newer message pushes the edited one off the cached pages: the editor remounts outside it.
      const queryKey = messagesQueryKey(channel.id);
      act(() => {
        queryClient.setQueryData<InfiniteData<{ messages: { id: string }[] }>>(
          queryKey,
          (data) =>
            data && {
              ...data,
              pages: data.pages.map((page) => ({
                ...page,
                messages: page.messages.filter((item) => item.id !== message.id),
              })),
            },
        );
      });
      expect(screen.queryByText('before')).not.toBeInTheDocument();
      expect(screen.getByLabelText('Edit message')).toHaveValue('draft text');

      // The feed loses access on a refetch (the editor unmounts with it) and recovers on Retry.
      await failNextFeedRead(channel.id, queryClient);
      expect(screen.queryByLabelText('Edit message')).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Retry', hidden: true }));
      expect(await screen.findByLabelText('Edit message')).toHaveValue('draft text');
    });

    it('disables Edit on other messages while a draft is open, and enables it after Cancel', async () => {
      const channel = await postChannel({ name: 'one-draft' });
      await createOwnMessage(channel.id, 'first');
      await createOwnMessage(channel.id, 'second');
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const first = (await screen.findByText('first')).closest('article')!;
      await user.click(feedButton('Message actions', first));
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      await user.type(screen.getByLabelText('Edit message'), ' typed');

      const second = screen.getByText('second').closest('article')!;
      await user.click(feedButton('Message actions', second));
      const edit = screen.getByRole('menuitem', { name: 'Edit' });
      expect(edit).toHaveAttribute('aria-disabled', 'true');
      await user.click(edit);
      expect(screen.getAllByLabelText('Edit message')).toHaveLength(1);
      expect(screen.getByLabelText('Edit message')).toHaveValue('first typed');
      await user.keyboard('{Escape}');

      await user.click(feedButton('Cancel'));
      const secondAgain = screen.getByText('second').closest('article')!;
      await user.click(feedButton('Message actions', secondAgain));
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      expect(screen.getByLabelText('Edit message')).toHaveValue('second');
    });

    it.each([
      ['a success closes the draft', 'ok'],
      ['a 409 loads the latest version', 'conflict'],
    ] as const)(
      'applies the save outcome after the editor remounted mid-request: %s',
      async (_, outcome) => {
        const channel = await postChannel({ name: `remount-save-${outcome}` });
        const message = await createOwnMessage(channel.id, 'before');
        const user = userEvent.setup();
        const { queryClient } = renderWithApi(view(channel.id));

        const item = (await screen.findByText('before')).closest('article')!;
        await user.click(feedButton('Message actions', item));
        await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
        const editor = screen.getByLabelText('Edit message');
        await user.clear(editor);
        await user.type(editor, 'mine');

        const patchUrl = `http://api.example.invalid/api/channels/${channel.id}/messages/${message.id}`;
        if (outcome === 'conflict') {
          await fetch(patchUrl, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ body: 'theirs', version: message.version }),
          });
        }
        // Hold the save until the editor has been unmounted by a feed error.
        let releaseSave: () => void = () => undefined;
        const saveHeld = new Promise<void>((release) => {
          releaseSave = release;
        });
        server.use(
          http.patch(
            `*/api/channels/${channel.id}/messages/${message.id}`,
            async () => {
              await saveHeld;
              return undefined;
            },
            { once: true },
          ),
        );
        await user.click(feedButton('Save'));
        await failNextFeedRead(channel.id, queryClient);
        expect(screen.queryByLabelText('Edit message')).not.toBeInTheDocument();

        await act(async () => {
          releaseSave();
          await waitFor(() => {
            expect(queryClient.isMutating()).toBe(0);
          });
        });
        // The save's outcome brings the feed back on its own: the success patches the cache, the
        // conflict refetches it.
        const feed = await screen.findByRole('log', { name: 'Channel messages' });

        if (outcome === 'ok') {
          expect(await within(feed).findByText('mine')).toBeInTheDocument();
          expect(screen.queryByLabelText('Edit message')).not.toBeInTheDocument();
        } else {
          expect(await screen.findByLabelText('Edit message')).toHaveValue('mine');
          const latest = await findLatestRegion();
          expect(within(latest).getByText('theirs')).toBeInTheDocument();
        }
      },
    );

    it('applies a save that answers after a channel switch to the channel it was sent to', async () => {
      const first = await postChannel({ name: 'switch-save-a' });
      const second = await postChannel({ name: 'switch-save-b' });
      const message = await createOwnMessage(first.id, 'before');
      await createOwnMessage(second.id, 'in b');
      const user = userEvent.setup();
      // The second channel is visited first, so the switch back to it finds it cached. The app would
      // remount the page (`kept-texts.test.tsx`); a feed that stays mounted must do as well.
      const { queryClient, rerender } = renderWithApi(view(second.id));
      expect(await screen.findByText('in b')).toBeInTheDocument();
      rerender(view(first.id));

      const item = (await screen.findByText('before')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      const editor = screen.getByLabelText('Edit message');
      await user.clear(editor);
      await user.type(editor, 'saved in a');

      let releaseSave: () => void = () => undefined;
      const saveHeld = new Promise<void>((release) => {
        releaseSave = release;
      });
      server.use(
        http.patch(
          `*/api/channels/${first.id}/messages/${message.id}`,
          async () => {
            await saveHeld;
            return undefined;
          },
          { once: true },
        ),
      );
      await user.click(feedButton('Save'));

      rerender(view(second.id));
      expect(await screen.findByText('in b')).toBeInTheDocument();
      const secondBefore = queryClient.getQueryData(messagesQueryKey(second.id));

      await act(async () => {
        releaseSave();
        await waitFor(() => {
          expect(queryClient.isMutating()).toBe(0);
        });
      });

      const bodies = (channelId: string) =>
        queryClient
          .getQueryData<InfiniteData<{ messages: { id: string; body: string }[] }>>(
            messagesQueryKey(channelId),
          )
          ?.pages.flatMap((page) => page.messages.map((item) => item.body));
      expect(bodies(first.id)).toEqual(['saved in a']);
      expect(queryClient.getQueryData(messagesQueryKey(second.id))).toBe(secondBefore);
      expect(bodies(second.id)).toEqual(['in b']);
      expect(screen.queryByLabelText('Edit message')).not.toBeInTheDocument();
      expect(queryFeedButton('Save')).toBeNull();

      // Back in the first channel the saved message shows, with no editor left open.
      rerender(view(first.id));
      expect(await screen.findByText('saved in a')).toBeInTheDocument();
      expect(screen.queryByLabelText('Edit message')).not.toBeInTheDocument();
    });

    it('shows a failed read of the latest version with a retry that only reads again', async () => {
      const channel = await postChannel({ name: 'latest-fails' });
      const message = await createOwnMessage(channel.id, 'before');
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const item = (await screen.findByText('before')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      const editor = screen.getByLabelText('Edit message');
      await user.clear(editor);
      await user.type(editor, 'mine');
      await fetch(`http://api.example.invalid/api/channels/${channel.id}/messages/${message.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body: 'theirs', version: message.version }),
      });

      const latestRead = ({ request }: { request: Request }) =>
        new URL(request.url).searchParams.get('limit') === '1';
      let failLatest = true;
      const patches = vi.fn();
      server.use(
        http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
          if (latestRead({ request }) && failLatest) {
            return HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 });
          }
          return undefined;
        }),
        http.patch(`*/api/channels/${channel.id}/messages/${message.id}`, () => {
          patches();
          return undefined;
        }),
      );

      await user.click(feedButton('Save'));
      const region = await findLatestRegion();
      expect(
        await within(region).findByText("Couldn't load the latest saved version."),
      ).toBeInTheDocument();
      expect(screen.getByLabelText('Edit message')).toHaveValue('mine');
      expect(patches).toHaveBeenCalledTimes(1);

      failLatest = false;
      await user.click(feedButton('Load again', region));
      await waitFor(() => {
        expect(within(latestRegion()).getByText('theirs')).toBeInTheDocument();
      });
      expect(
        within(latestRegion()).queryByText("Couldn't load the latest saved version."),
      ).not.toBeInTheDocument();
      expect(patches).toHaveBeenCalledTimes(1);
      expect(screen.getByLabelText('Edit message')).toHaveValue('mine');
    });

    it('after a 409 shows the latest text and saves over it only when the user confirms', async () => {
      const channel = await postChannel({ name: 'reconcile-edit' });
      const message = await createOwnMessage(channel.id, 'before');
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const item = (await screen.findByText('before')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      const editor = screen.getByLabelText('Edit message');
      await user.clear(editor);
      await user.type(editor, 'mine');

      // Another tab saves version 2 while this editor is still based on version 1.
      const patchUrl = `http://api.example.invalid/api/channels/${channel.id}/messages/${message.id}`;
      const other = await fetch(patchUrl, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body: 'theirs', version: message.version }),
      });
      expect(other.status).toBe(200);

      const sentVersions: number[] = [];
      const onRequest = ({ request }: { request: Request }) => {
        if (request.method === 'PATCH') {
          void request
            .clone()
            .json()
            .then((body: { version: number }) => sentVersions.push(body.version));
        }
      };
      server.events.on('request:start', onRequest);
      try {
        await user.click(feedButton('Save'));
        expect(await screen.findByRole('alert', { hidden: true })).toHaveTextContent(
          'The message was edited elsewhere. Review it and try again.',
        );
        const latest = await findLatestRegion();
        expect(within(latest).getByText('theirs')).toBeInTheDocument();
        expect(screen.getByLabelText('Edit message')).toHaveValue('mine');

        // A plain Save still sends the old base version: the refetch did not move it.
        await user.click(feedButton('Save'));
        expect(await screen.findByRole('alert', { hidden: true })).toHaveTextContent(
          'edited elsewhere',
        );
        expect(screen.getByLabelText('Edit message')).toHaveValue('mine');

        await user.click(feedButton('Save my text over it', latestRegion()));
        await waitFor(() => {
          expect(screen.queryByLabelText('Edit message')).not.toBeInTheDocument();
        });
      } finally {
        server.events.removeListener('request:start', onRequest);
      }

      const list = await screen.findByRole('log', { name: 'Channel messages' });
      expect(await within(list).findByText('mine')).toBeInTheDocument();
      expect(sentVersions).toEqual([1, 1, 2]);
    });

    it('keeps the draft on a server error', async () => {
      const channel = await postChannel({ name: 'error-edit' });
      const message = await createOwnMessage(channel.id, 'before');
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const item = (await screen.findByText('before')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      const editor = screen.getByLabelText('Edit message');
      await user.clear(editor);
      await user.type(editor, 'new');

      server.use(
        http.patch(`*/api/channels/${channel.id}/messages/${message.id}`, () =>
          HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
        ),
      );
      await user.click(feedButton('Save'));

      expect(await screen.findByRole('alert', { hidden: true })).toHaveTextContent(
        'The server answered with an error. Try again a little later.',
      );
      expect(screen.getByLabelText('Edit message')).toHaveValue('new');
    });
    it('offers Delete on an own message and hides it on a message from someone else to a member', async () => {
      // A plain workspace member: channel managers may also delete others' messages (UL-478).
      ensureSessionHandlers();
      sessionStore.setState({ accessToken: 'msw-member-token' });
      const channel = await postChannel({ name: 'own-delete' });
      await createOwnMessage(channel.id, 'mine');
      const messagesKey = 'api-mocks.messages';
      const before = localStorage.getItem(messagesKey);
      const rostersKey = 'api-mocks.channel-rosters';
      const rostersBefore = localStorage.getItem(rostersKey);
      let seededOther: { id: string; body: string; authorId: string } | undefined;
      try {
        const map = new Map<string, unknown>(JSON.parse(before ?? '[]') as [string, unknown][]);
        const list =
          (map.get(channel.id) as { id: string; authorId: string; body: string }[] | undefined) ??
          [];
        const own = list.find((item) => item.authorId === CURRENT_USER_ID);
        if (own) {
          seededOther = {
            ...own,
            id: uuidv7(),
            authorId: '00000000-0000-7000-8000-000000000009',
            body: 'theirs',
          };
          list.push(seededOther);
        }
        localStorage.setItem(messagesKey, JSON.stringify([...map.entries()]));
        // A plain member of the channel too: its creator would be its admin (UL-478).
        localStorage.setItem(
          rostersKey,
          JSON.stringify([
            [channel.id, [{ userId: CURRENT_USER_ID, name: 'Ada', role: 'MEMBER' }]],
          ]),
        );
        server.resetHandlers(...createApiHandlers());

        renderWithApi(view(channel.id));
        const items = await screen.findAllByRole('article');
        expect(items).toHaveLength(2);

        const ownItem = screen.getByText('mine').closest('article')!;
        await userEvent.click(feedButton('Message actions', ownItem));
        expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();

        // UL-283: the actions menu itself stays on any readable message — «Create task»
        // applies to others' messages too; only Delete must be missing there. The open menu
        // swallows outside clicks, so close it before opening the other message's one.
        await userEvent.keyboard('{Escape}');
        const otherItem = screen.getByText(seededOther!.body).closest('article')!;
        await userEvent.click(feedButton('Message actions', otherItem));
        expect(screen.queryByRole('menuitem', { name: 'Delete' })).not.toBeInTheDocument();
        expect(screen.getByRole('menuitem', { name: 'Create task' })).toBeInTheDocument();
      } finally {
        if (before === null) localStorage.removeItem(messagesKey);
        else localStorage.setItem(messagesKey, before);
        if (rostersBefore === null) localStorage.removeItem(rostersKey);
        else localStorage.setItem(rostersKey, rostersBefore);
        server.resetHandlers(...createApiHandlers());
      }
    });

    it.each([
      ['a card', false],
      ['one without its pull request (UL-1137)', true],
    ])('names GitHub, not the stand-in, when a moderator deletes %s', async (_, markOnly) => {
      const channel = await postChannel({ name: `admin-delete-card-${String(markOnly)}` });
      await createOwnMessage(channel.id, 'mine');
      const messagesKey = 'api-mocks.messages';
      const before = localStorage.getItem(messagesKey);
      try {
        const map = new Map<string, unknown>(JSON.parse(before ?? '[]') as [string, unknown][]);
        const list = map.get(channel.id) as Record<string, unknown>[];
        Object.assign(list[0]!, {
          authorId: '00000000-0000-7000-8000-000000000009',
          ...(markOnly
            ? { isPullRequest: true }
            : {
                pullRequest: {
                  number: 12,
                  title: 'Add the launch checklist',
                  url: 'https://github.com/acme/web/pull/12',
                  authorLogin: 'octocat',
                  state: 'OPEN',
                  ciState: null,
                  reviewState: null,
                  reviewRequested: 0,
                },
              }),
        });
        localStorage.setItem(messagesKey, JSON.stringify([...map.entries()]));
        server.resetHandlers(...createApiHandlers());
        const user = userEvent.setup();
        renderWithApi(view(channel.id));

        const row = (
          markOnly
            ? await screen.findByText('mine')
            : await screen.findByTestId('pull-request-card')
        ).closest('article')!;
        expect(within(row).getByText('GitHub')).toBeInTheDocument();
        await user.click(feedButton('Message actions', row));
        await user.click(screen.getByRole('menuitem', { name: 'Delete' }));

        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText(/This is GitHub's message/)).toBeInTheDocument();
      } finally {
        if (before === null) localStorage.removeItem(messagesKey);
        else localStorage.setItem(messagesKey, before);
        server.resetHandlers(...createApiHandlers());
      }
    });

    it("lets a workspace admin delete someone else's message, labelled as deleted by admin", async () => {
      // The mock user is the workspace OWNER unless signed in as the member.
      const channel = await postChannel({ name: 'admin-delete' });
      await createOwnMessage(channel.id, 'mine');
      const messagesKey = 'api-mocks.messages';
      const before = localStorage.getItem(messagesKey);
      try {
        const map = new Map<string, unknown>(JSON.parse(before ?? '[]') as [string, unknown][]);
        const list =
          (map.get(channel.id) as { id: string; authorId: string; body: string }[] | undefined) ??
          [];
        const own = list.find((item) => item.authorId === CURRENT_USER_ID)!;
        list.push({
          ...own,
          id: uuidv7(),
          authorId: '00000000-0000-7000-8000-000000000009',
          body: 'spam from someone',
        });
        localStorage.setItem(messagesKey, JSON.stringify([...map.entries()]));
        server.resetHandlers(...createApiHandlers());
        const user = userEvent.setup();
        const first = renderWithApi(view(channel.id));

        const otherItem = (await screen.findByText('spam from someone')).closest('article')!;
        await user.click(feedButton('Message actions', otherItem));
        // Delete only: nobody edits someone else's message.
        expect(screen.queryByRole('menuitem', { name: 'Edit' })).not.toBeInTheDocument();
        await user.click(screen.getByRole('menuitem', { name: 'Delete' }));

        const dialog = await screen.findByRole('dialog');
        expect(within(dialog).getByText("Delete member's message")).toBeInTheDocument();
        expect(within(dialog).getByText(/This is Member's message/)).toBeInTheDocument();
        await user.click(within(dialog).getByRole('button', { name: 'Delete' }));

        await waitFor(() => {
          expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        });
        expect(screen.queryByText('spam from someone')).not.toBeInTheDocument();
        const tombstone = (await screen.findByText('Message deleted by admin')).closest('article')!;
        expect(queryFeedButton('Message actions', tombstone)).not.toBeInTheDocument();
        expect(screen.getByText('mine')).toBeInTheDocument();

        first.unmount();
        renderWithApi(view(channel.id));
        expect(await screen.findByText('Message deleted by admin')).toBeInTheDocument();
        expect(screen.queryByText('Message deleted')).not.toBeInTheDocument();
      } finally {
        if (before === null) localStorage.removeItem(messagesKey);
        else localStorage.setItem(messagesKey, before);
        server.resetHandlers(...createApiHandlers());
      }
    });

    it('keeps the plain confirmation for an own message of a workspace admin', async () => {
      const channel = await postChannel({ name: 'admin-own-delete' });
      await createOwnMessage(channel.id, 'my own');
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const item = (await screen.findByText('my own')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByText('Delete message')).toBeInTheDocument();
      expect(within(dialog).queryByText(/not yours/)).not.toBeInTheDocument();
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }));

      expect(await screen.findByText('Message deleted')).toBeInTheDocument();
      expect(screen.queryByText('Message deleted by admin')).not.toBeInTheDocument();
    });

    it('cancels deletion in the confirmation dialog without removing the message', async () => {
      const channel = await postChannel({ name: 'cancel-delete' });
      await createOwnMessage(channel.id, 'keep me');
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const item = (await screen.findByText('keep me')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }));

      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByText('Delete message')).toBeInTheDocument();
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(screen.getByText('keep me')).toBeInTheDocument();
    });

    it('deletes the message on confirm, renders the tombstone without actions, and persists after remount', async () => {
      const channel = await postChannel({ name: 'confirm-delete' });
      await createOwnMessage(channel.id, 'secret text');
      const user = userEvent.setup();
      const first = renderWithApi(view(channel.id));

      const item = (await screen.findByText('secret text')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }));

      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(screen.queryByText('secret text')).not.toBeInTheDocument();
      const tombstone = (await screen.findByText('Message deleted')).closest('article')!;
      expect(queryFeedButton('Message actions', tombstone)).not.toBeInTheDocument();

      first.unmount();
      renderWithApi(view(channel.id));
      const persistedTombstone = (await screen.findByText('Message deleted')).closest('article')!;
      expect(screen.queryByText('secret text')).not.toBeInTheDocument();
      expect(queryFeedButton('Message actions', persistedTombstone)).not.toBeInTheDocument();
    });

    it('shows an error alert in the delete dialog when the server fails', async () => {
      const channel = await postChannel({ name: 'error-delete' });
      const message = await createOwnMessage(channel.id, 'fail delete');
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const item = (await screen.findByText('fail delete')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }));

      server.use(
        http.delete(`*/api/channels/${channel.id}/messages/${message.id}`, () =>
          HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
        ),
      );
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }));

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        "Couldn't delete the message. Try again.",
      );
      expect(screen.getByText('fail delete')).toBeInTheDocument();
    });

    async function deleteViaApi(channelId: string, messageId: string) {
      const response = await fetch(
        `http://api.example.invalid/api/channels/${channelId}/messages/${messageId}`,
        { method: 'DELETE' },
      );
      if (!response.ok) throw new Error('deleteViaApi failed');
    }

    it('shows the api reason in the delete dialog when deleting is forbidden', async () => {
      const channel = await postChannel({ name: 'forbidden-delete' });
      const message = await createOwnMessage(channel.id, 'not yours to delete');
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const item = (await screen.findByText('not yours to delete')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
      server.use(
        http.delete(`*/api/channels/${channel.id}/messages/${message.id}`, () =>
          HttpResponse.json(
            {
              statusCode: 403,
              code: 'message.delete_forbidden',
              message: 'Message deletion forbidden',
              error: 'Forbidden',
            },
            { status: 403 },
          ),
        ),
      );
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }));

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        'You cannot delete this message.',
      );
    });

    it('closes the delete dialog on a 404 and refreshes the feed', async () => {
      const channel = await postChannel({ name: 'gone-delete' });
      const message = await createOwnMessage(channel.id, 'already gone');
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const item = (await screen.findByText('already gone')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
      // Deleted elsewhere meanwhile; this tab's delete then finds nothing it may see.
      await deleteViaApi(channel.id, message.id);
      server.use(
        http.delete(`*/api/channels/${channel.id}/messages/${message.id}`, () =>
          HttpResponse.json(
            {
              statusCode: 404,
              code: 'message.not_found',
              message: 'Message not found',
              error: 'Not Found',
            },
            { status: 404 },
          ),
        ),
      );
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(await screen.findByText('Message deleted')).toBeInTheDocument();
      expect(screen.queryByText('already gone')).not.toBeInTheDocument();
    });

    it('drops a delete chosen in one channel when the user switches to another', async () => {
      const first = await postChannel({ name: 'switch-delete-a' });
      const second = await postChannel({ name: 'switch-delete-b' });
      await createOwnMessage(first.id, 'chosen here');
      await createOwnMessage(second.id, 'other channel');
      const user = userEvent.setup();
      // Both channels are cached, so switching keeps the feed mounted (no loading state between).
      const { rerender } = renderWithApi(view(second.id));
      expect(await screen.findByText('other channel')).toBeInTheDocument();
      rerender(view(first.id));

      const item = (await screen.findByText('chosen here')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
      expect(await screen.findByRole('dialog')).toBeInTheDocument();

      rerender(view(second.id));
      expect(await screen.findByText('other channel')).toBeInTheDocument();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      rerender(view(first.id));
      expect(await screen.findByText('chosen here')).toBeInTheDocument();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('offers no Edit or Delete on own messages of an archived channel', async () => {
      const channel = await postChannel({ name: 'archived-actions' });
      await createOwnMessage(channel.id, 'frozen');
      server.use(
        http.get(`*/api/workspaces/${SLUG}/channels/${channel.id}`, () =>
          HttpResponse.json({
            id: channel.id,
            name: 'archived-actions',
            description: '',
            type: 'PUBLIC',
            archivedAt: '2026-11-30T12:00:00.000Z',
            canManageChannel: false,
          }),
        ),
      );
      renderWithApi(view(channel.id));

      const item = (await screen.findByText('frozen')).closest('article')!;
      expect(await screen.findByText('Archived')).toBeInTheDocument();
      // Reading is still allowed, so the menu stays for Forward (UL-200): only the changes go.
      await userEvent.click(feedButton('Message actions', item));
      expect(screen.getByRole('menuitem', { name: 'Forward' })).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: 'Edit' })).not.toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: 'Delete' })).not.toBeInTheDocument();
    });

    it('closes the open editor when its message was deleted elsewhere and shows the tombstone', async () => {
      const channel = await postChannel({ name: 'edit-deleted' });
      const message = await createOwnMessage(channel.id, 'edit me');
      const user = userEvent.setup();
      renderWithApi(view(channel.id));

      const item = (await screen.findByText('edit me')).closest('article')!;
      await user.click(feedButton('Message actions', item));
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
      await user.type(screen.getByLabelText('Edit message'), ' more');
      await deleteViaApi(channel.id, message.id);
      await user.click(feedButton('Save'));

      await waitFor(() => {
        expect(screen.queryByLabelText('Edit message')).not.toBeInTheDocument();
      });
      expect(await screen.findByText('Message deleted')).toBeInTheDocument();
    });
  });
});

describe('ChannelView when a later read of the channel fails (UL-845)', () => {
  const channelUrl = `*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`;

  /** An open channel with a file waiting in the composer; `status` answers the reads after that. */
  async function openWithFile() {
    const read = { status: 200 };
    server.use(
      http.get(channelUrl, () =>
        read.status === 200
          ? HttpResponse.json({
              id: CHANNEL_ID,
              name: 'general',
              description: '',
              type: 'PUBLIC',
              projectKey: KEY,
              archivedAt: null,
              canManageChannel: false,
            })
          : HttpResponse.json({ statusCode: read.status, message: 'no' }, { status: read.status }),
      ),
      http.post('*/api/files/upload-url', () => new Promise<never>(() => undefined)),
    );
    const { queryClient } = renderWithApi(view());
    await userEvent.upload(
      await screen.findByTestId('composer-file-input'),
      new File(['x'], 'notes.txt', { type: 'text/plain' }),
    );
    const readAgain = async (status: number) => {
      read.status = status;
      await act(async () => {
        await queryClient.invalidateQueries({
          queryKey: [`/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`],
        });
        // The screen follows the answer by a timer tick.
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    };
    return { readAgain };
  }

  it.each([503, 429])('keeps the composer and the chosen file after a %i', async (status) => {
    const { readAgain } = await openWithFile();

    await readAgain(status);

    expect(screen.getByRole('list', { name: 'Attached files' })).toHaveTextContent('notes.txt');
    expect(screen.getByRole('combobox', { name: 'Message' })).toBeInTheDocument();
  });

  it.each([403, 404])('closes the page on a %i', async (status) => {
    const { readAgain } = await openWithFile();

    await readAgain(status);

    await waitFor(() => {
      expect(screen.queryByRole('combobox', { name: 'Message' })).not.toBeInTheDocument();
    });
    expect(screen.queryByRole('list', { name: 'Attached files' })).not.toBeInTheDocument();
  });

  it('keeps the person chosen for an invite when a later read of the roster fails', async () => {
    let fail = false;
    server.use(
      http.get(`${channelUrl}/members`, () =>
        fail
          ? HttpResponse.json({ statusCode: 503, message: 'no' }, { status: 503 })
          : HttpResponse.json({
              canInvite: true,
              inviteCandidates: [{ userId: PEER_ID, name: 'Мария' }],
              members: [],
            }),
      ),
      http.get(`${channelUrl}/invites`, () => HttpResponse.json([])),
      http.get(channelUrl, () =>
        HttpResponse.json({
          id: CHANNEL_ID,
          name: 'general',
          description: '',
          type: 'PRIVATE',
          projectKey: KEY,
          archivedAt: null,
          canManageChannel: true,
        }),
      ),
    );
    const { queryClient } = renderWithApi(view());
    await chooseInMenu(userEvent.setup(), 'Members');
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findAllByRole('button');
    await waitFor(() => {
      expect(dialog.querySelector('form')).not.toBeNull();
    });
    const form = dialog.querySelector('form');

    fail = true;
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: [`/api/workspaces/${SLUG}/channels/${CHANNEL_ID}/members`],
      });
      // The screen follows the answer by a timer tick.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(form).toBeInTheDocument();
  });
});

describe('ChannelView after a refusal (UL-845)', () => {
  beforeEach(() => {
    resetComposerDrafts();
  });

  const channelUrl = `*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`;
  const detailKey = [`/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`];
  const membersKey = [`${detailKey[0]!}/members`];

  /** The app's access listeners on a socket the test drives. */
  function listen(queryClient: ReturnType<typeof createQueryClient>) {
    const listeners = new Map<string, (payload: unknown) => void>();
    const socket = {
      connected: true,
      on: (event: string, listener: (payload: unknown) => void) => {
        listeners.set(event, listener);
      },
      off: () => undefined,
    } as unknown as Pick<AppSocket, 'on' | 'off' | 'connected'>;
    const stop = subscribeToChannelAccess(queryClient, socket);
    return { listeners, stop };
  }

  /** Waits for the screen too: it follows an answer by a timer tick. */
  async function settle(change: () => unknown) {
    await act(async () => {
      await change();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
  }

  function open({ holdFirst = false } = {}) {
    const read = { status: 200, held: holdFirst, count: 0, release: () => undefined as unknown };
    server.use(
      http.get(channelUrl, async () => {
        const { status } = read;
        read.count += 1;
        if (read.held) {
          read.held = false;
          await new Promise<void>((resolve) => {
            read.release = resolve;
          });
        }
        return status === 200
          ? HttpResponse.json({
              id: CHANNEL_ID,
              name: 'secretname',
              description: '',
              type: 'PRIVATE',
              projectKey: KEY,
              archivedAt: null,
              canManageChannel: true,
            })
          : HttpResponse.json({ statusCode: status, message: 'no' }, { status });
      }),
    );
    const queryClient = createQueryClient({ retry: false });
    const access = listen(queryClient);
    const { unmount } = renderWithApi(view(), { queryClient });
    const readAs = async (status: number) => {
      read.status = status;
      await settle(() => queryClient.invalidateQueries({ queryKey: detailKey }));
    };
    const removed = (channelId = CHANNEL_ID) => {
      access.listeners.get(CHANNEL_REMOVED_EVENT)?.({ channelIds: [channelId] });
    };
    return { queryClient, read, readAs, removed, unmount, stop: access.stop };
  }

  const heading = () => screen.queryByRole('heading', { level: 1, name: /secretname/ });
  const composer = () => screen.queryByRole('combobox', { name: 'Message' });

  it.each(['no event', 'channel:removed before', 'channel:removed after'])(
    'stays closed through a 5xx until a read succeeds (%s)',
    async (event) => {
      const page = open();
      await userEvent.type(await screen.findByRole('combobox', { name: 'Message' }), 'unsent');

      if (event === 'channel:removed before') {
        page.read.status = 404;
        await settle(page.removed);
      } else {
        await page.readAs(404);
      }
      if (event === 'channel:removed after') await settle(page.removed);
      expect(heading()).not.toBeInTheDocument();
      expect(composer()).not.toBeInTheDocument();

      await page.readAs(500);
      expect(heading()).not.toBeInTheDocument();
      expect(composer()).not.toBeInTheDocument();
      expect(screen.queryByDisplayValue('unsent')).not.toBeInTheDocument();

      await page.readAs(200);
      expect(heading()).toBeInTheDocument();
      // The unsent message is the author's own: it comes back with the access.
      expect(composer()).toHaveValue('unsent');
      page.stop();
    },
  );

  it.each([500, 429])(
    'shows nothing of the channel after channel:removed and a %i until a read succeeds',
    async (status) => {
      const page = open();
      await userEvent.type(await screen.findByRole('combobox', { name: 'Message' }), 'unsent');

      page.read.status = status;
      await settle(page.removed);
      expect(heading()).not.toBeInTheDocument();
      expect(composer()).not.toBeInTheDocument();

      await page.readAs(status);
      expect(heading()).not.toBeInTheDocument();
      await page.readAs(200);
      expect(composer()).toHaveValue('unsent');
      page.stop();
    },
  );

  it('keeps the page, draft and file through channel:removed when the channel is still readable', async () => {
    server.use(http.post('*/api/files/upload-url', () => new Promise<never>(() => undefined)));
    const page = open();
    const input = await screen.findByRole('combobox', { name: 'Message' });
    await userEvent.type(input, 'unsent');
    await userEvent.upload(
      screen.getByTestId('composer-file-input'),
      new File(['x'], 'notes.txt', { type: 'text/plain' }),
    );

    // Three in a row: one read each, and no more.
    const before = page.read.count;
    await settle(() => {
      page.removed();
      page.removed();
      page.removed();
    });
    await settle(() => undefined);
    expect(page.read.count - before).toBeLessThanOrEqual(3);

    // The same element: the composer was never taken away.
    expect(composer()).toBe(input);
    expect(input).toHaveValue('unsent');
    expect(screen.getByRole('list', { name: 'Attached files' })).toHaveTextContent('notes.txt');
    // The mark ended with the success: a later failure keeps the page.
    await page.readAs(500);
    expect(composer()).toBe(input);
    page.stop();
  });

  it('ends on the open channel when a removed person is added back during a slow read', async () => {
    const page = open();
    await screen.findByRole('combobox', { name: 'Message' });

    page.read.status = 404;
    page.read.held = true;
    await settle(page.removed);
    const releaseOld = page.read.release;
    // Added back: the next read, of a second event here, overtakes the old one.
    page.read.status = 200;
    await settle(page.removed);
    await settle(releaseOld);

    expect(heading()).toBeInTheDocument();
    expect(composer()).toBeInTheDocument();
    page.stop();
  });

  it('changes nothing on channel:removed of another channel', async () => {
    const page = open();
    await screen.findByRole('combobox', { name: 'Message' });
    const before = page.read.count;

    await settle(() => {
      page.removed(PEER_ID);
    });
    expect(page.read.count).toBe(before);
    await page.readAs(500);
    expect(composer()).toBeInTheDocument();
    page.stop();
  });

  it('keeps nothing of a closed channel after channel:removed', async () => {
    const page = open();
    await screen.findByRole('combobox', { name: 'Message' });
    page.unmount();

    await settle(page.removed);

    expect(page.queryClient.getQueryData(detailKey)).toBeUndefined();
    page.stop();
  });

  it('ignores a slow first read that ends after the refusal', async () => {
    const page = open({ holdFirst: true });
    await waitFor(() => {
      expect(page.read.held).toBe(false);
    });
    page.read.status = 404;
    await settle(page.removed);
    await settle(page.read.release);
    expect(heading()).not.toBeInTheDocument();

    await page.readAs(500);
    expect(heading()).not.toBeInTheDocument();
    expect(composer()).not.toBeInTheDocument();
    page.stop();
  });

  it('does not show a refused roster again after a 5xx', async () => {
    let status = 200;
    server.use(
      http.get(`${channelUrl}/members`, () =>
        status === 200
          ? HttpResponse.json({
              canInvite: false,
              inviteCandidates: [],
              members: [{ userId: PEER_ID, name: 'secretmember', role: 'MEMBER' }],
            })
          : HttpResponse.json({ statusCode: status, message: 'no' }, { status }),
      ),
    );
    const page = open();
    await chooseInMenu(userEvent.setup(), 'Members');
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('secretmember');
    const readRoster = async (next: number) => {
      status = next;
      await settle(() => page.queryClient.invalidateQueries({ queryKey: membersKey }));
    };

    await readRoster(404);
    expect(within(dialog).queryByText('secretmember')).not.toBeInTheDocument();
    await readRoster(500);
    expect(within(dialog).queryByText('secretmember')).not.toBeInTheDocument();
    await readRoster(200);
    expect(within(dialog).getByText('secretmember')).toBeInTheDocument();
    page.stop();
  });
});

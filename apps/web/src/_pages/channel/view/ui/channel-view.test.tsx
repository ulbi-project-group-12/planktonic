import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { uuidv7 } from '@/shared/lib';
import { renderWithApi } from '@/shared/lib/testing';
import { ChannelView } from './channel-view';

const SLUG = 'chan-view';
const KEY = 'WEB';
const CHANNEL_ID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';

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

const view = (channelId = CHANNEL_ID) => <ChannelView workspaceSlug={SLUG} channelId={channelId} />;

describe('ChannelView', () => {
  beforeEach(async () => {
    sessionStore.setState({ accessToken: undefined });
    await postWorkspace({ name: 'Alpha Team', slug: SLUG });
    await postProject({ name: 'Веб приложение', key: KEY });
  });

  it('shows a skeleton while the channel loads', () => {
    server.use(
      http.get(`*/api/workspaces/${SLUG}/channels/${CHANNEL_ID}`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return HttpResponse.json({
          id: CHANNEL_ID,
          name: 'общий',
          description: '',
          type: 'PUBLIC',
        });
      }),
    );
    renderWithApi(view());
    expect(screen.getByRole('status', { name: 'Загружаем канал' })).toBeInTheDocument();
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

    await waitFor(() => {
      expect(dialog.queryByText('Борис')).not.toBeInTheDocument();
    });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(dialog.getByText('Анна')).toBeInTheDocument();
  });

  it('creates an invitation for the selected project member', async () => {
    const channel = await postChannel({ name: 'закрытое обсуждение', type: 'PRIVATE' });
    const recipientId = uuidv7();
    const inviteId = uuidv7();
    const channelUrl = `*/api/workspaces/${SLUG}/channels/${channel.id}`;
    const createInvite = vi.fn(async ({ request }: { request: Request }) => {
      const body: unknown = await request.json();
      expect(body).toEqual({ recipientId });
      return HttpResponse.json(
        { id: inviteId, recipientId, expiresAt: new Date().toISOString() },
        { status: 201 },
      );
    });
    server.use(
      http.get(`${channelUrl}/members`, () =>
        HttpResponse.json({
          canInvite: true,
          inviteCandidates: [{ userId: recipientId, name: 'Борис' }],
          members: [],
        }),
      ),
      http.post(`${channelUrl}/invites`, createInvite),
    );

    const user = userEvent.setup();
    renderWithApi(view(channel.id), { locale: 'ru' });
    await user.click(await screen.findByRole('button', { name: 'Участники' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Участники канала' }));
    const inviteButton = await dialog.findByRole('button', { name: 'Пригласить' });
    expect(inviteButton).toBeDisabled();
    await user.selectOptions(dialog.getByLabelText('Кого пригласить'), recipientId);
    await user.click(inviteButton);

    expect(await dialog.findByText(/Приглашение создано/)).toBeInTheDocument();
    expect(dialog.getByLabelText('Ссылка на приглашение')).toHaveValue(
      new URL(`/channel-invite/${SLUG}/${channel.id}/${inviteId}`, window.location.origin).href,
    );
    expect(createInvite).toHaveBeenCalledTimes(1);
    expect(dialog.queryByText('Борис', { selector: 'li' })).not.toBeInTheDocument();
  });

  it('shows the channel name, workspace caption and description', async () => {
    const channel = await postChannel({ name: 'общий', description: 'Общие обсуждения' });
    renderWithApi(view(channel.id));

    expect(await screen.findByRole('heading', { name: 'общий' })).toBeInTheDocument();
    expect(screen.getByText('В пространстве Alpha Team')).toBeInTheDocument();
    expect(screen.getByText('Общие обсуждения')).toBeInTheDocument();
    expect(await screen.findByText('No messages in this channel yet')).toBeInTheDocument();
  });

  it('shows stored messages with author, time and text', async () => {
    const channel = await postChannel({ name: 'история' });
    await postMessage(channel.id, 'Привет из истории');
    renderWithApi(view(channel.id));

    const text = await screen.findByText('Привет из истории');
    const item = text.closest('li');
    expect(item).toHaveTextContent('Ada');
    expect(item?.querySelector('time')).not.toBeNull();
    expect(screen.queryByText('No messages in this channel yet')).not.toBeInTheDocument();
  });

  it('sends a message and shows it again after a full remount', async () => {
    const channel = await postChannel({ name: 'отправка' });
    const user = userEvent.setup();
    const first = renderWithApi(view(channel.id));

    const input = await screen.findByLabelText('Message');
    await user.type(input, 'Первое сообщение');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('Первое сообщение')).toBeInTheDocument();
    expect(input).toHaveValue('');

    first.unmount();
    renderWithApi(view(channel.id));
    expect(await screen.findByText('Первое сообщение')).toBeInTheDocument();
  });

  it('keeps the draft and explains a failed send', async () => {
    const channel = await postChannel({ name: 'ошибки отправки' });
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    const input = await screen.findByLabelText('Message');
    await user.type(input, 'Не отправилось');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText("Couldn't send the message. Try again.")).toBeInTheDocument();
    expect(input).toHaveValue('Не отправилось');
  });

  it('retries a failed send with the same clientMsgId, then starts a new key', async () => {
    const channel = await postChannel({ name: 'повтор' });
    const keys: string[] = [];
    server.use(
      http.post(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
        const body = (await request.clone().json()) as { clientMsgId: string };
        keys.push(body.clientMsgId);
        // The first attempt is lost on the network; later ones fall through to the stateful mock.
        return keys.length === 1 ? HttpResponse.error() : undefined;
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    const input = await screen.findByLabelText('Message');
    await user.type(input, 'Once');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText("Couldn't send the message. Try again.")).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Once')).toBeInTheDocument();

    await user.type(input, 'Twice');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Twice')).toBeInTheDocument();

    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('shows a message sent while the first history load is still pending', async () => {
    const channel = await postChannel({ name: 'ранняя отправка' });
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
    const channel = await postChannel({ name: 'полная страница' });
    for (let i = 1; i <= 50; i += 1) await postMessage(channel.id, `old ${String(i)}`);
    // jsdom lays nothing out: give lists a height so "scrolled to the end" is observable.
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    const list = await screen.findByRole('list', { name: 'Channel messages' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(50);
    list.scrollTop = 0;
    await user.type(screen.getByLabelText('Message'), 'newest');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await within(list).findByText('newest')).toBeInTheDocument();
    expect(within(list).getAllByRole('listitem')).toHaveLength(50);
    expect(list.scrollTop).toBe(1000);
    height.mockRestore();
  });

  it('lands on the newest message again after a failed refetch is retried', async () => {
    const channel = await postChannel({ name: 'после ошибки' });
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
    await user.click(await screen.findByRole('button', { name: 'Retry' }));

    const list = await screen.findByRole('list', { name: 'Channel messages' });
    await waitFor(() => {
      expect(list.scrollTop).toBe(1000);
    });
    height.mockRestore();
  });

  it('shows the api reason when sending is forbidden', async () => {
    const channel = await postChannel({ name: 'архив' });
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

    expect(
      await screen.findByText('You cannot send messages to this channel.'),
    ).toBeInTheDocument();
  });

  it('speaks Russian in the feed and the composer', async () => {
    const channel = await postChannel({ name: 'русский' });
    renderWithApi(view(channel.id), { locale: 'ru' });

    expect(await screen.findByText('В канале пока нет сообщений')).toBeInTheDocument();
    expect(screen.getByLabelText('Сообщение')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Отправить' })).toBeInTheDocument();
  });

  it('answers "not found or no access" for a channel the api does not know', async () => {
    renderWithApi(view());

    expect(
      await screen.findByRole('heading', { name: 'Канал не найден или нет доступа' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'К пространству' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}`,
    );
    expect(screen.queryByRole('button', { name: 'Повторить' })).not.toBeInTheDocument();
  });

  it('offers a retry on a server error and shows the channel after it', async () => {
    // Channel names are unique per workspace; each test seeds its own.
    const channel = await postChannel({ name: 'повторы' });
    server.use(
      http.get(`*/api/workspaces/${SLUG}/channels/${channel.id}`, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(channel.id));

    expect(
      await screen.findByRole('heading', { name: 'Не удалось загрузить канал' }),
    ).toBeInTheDocument();

    server.resetHandlers();
    await user.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByRole('heading', { name: 'повторы' })).toBeInTheDocument();
  });
});

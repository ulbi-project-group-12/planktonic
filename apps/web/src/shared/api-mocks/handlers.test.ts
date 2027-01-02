import {
  ListBoardColumnsResponseSchema,
  ChannelInviteResponseSchema,
  ChannelMembersResponseSchema,
  ChannelResponseSchema,
  MessageSeq,
  RegisterResponseSchema,
  TaskResponseSchema,
  ProjectVersionConflictResponseSchema,
  TaskVersionConflictResponseSchema,
  BoardResponseSchema,
  MoveTaskResponseSchema,
} from '@app/contracts';
import { expect, it, vi } from 'vitest';
import { getAuthRegisterMockHandler409, getMessagesListResponseMock } from '.';
import { ApiError, authRegister, messagesList } from '../api';
import { uuidv7 } from '../lib';
import { createApiHandlers, MOCK_EMAIL_LINK_CODE, mockTaskUpdateServerError } from '.';
import { server } from '../api-mocks-node';

const registration = {
  name: 'Ada',
  email: 'ada@example.com',
  password: 'test-password',
  confirmPassword: 'test-password',
};

it('mocks registration through the default handler set without a backend', async () => {
  // Vitest starts the server with createApiHandlers() and errors on unhandled requests.
  const response = await fetch('http://api.example.invalid/api/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(registration),
  });

  expect(response.status).toBe(201);
  const body: unknown = await response.json();
  expect(RegisterResponseSchema.parse(body)).toEqual({
    id: '019a8f00-0000-7000-8000-000000000004',
    name: 'Ada',
    email: 'ada@example.com',
  });
});

it('lets one test replace a response with a generated error handler', async () => {
  const body = {
    statusCode: 409 as const,
    code: 'auth.email_taken' as const,
    message: 'Email is taken',
    issues: [
      { path: 'email' as const, code: 'auth.email_taken' as const, message: 'Email is taken' },
    ],
  };
  server.use(getAuthRegisterMockHandler409(body));

  const request = authRegister(registration);
  await expect(request).rejects.toBeInstanceOf(ApiError);
  await expect(request).rejects.toMatchObject({ status: 409, body });
});

it('restores the default response after a test that overrode it', async () => {
  await expect(authRegister(registration)).resolves.toMatchObject({ name: 'Ada' });
});

it('generates message sequence numbers the contract accepts', () => {
  for (const message of getMessagesListResponseMock().messages) {
    expect(MessageSeq.safeParse(message.seq).success).toBe(true);
  }
});

it('stores posted messages, pages them and answers a retry with the same row', async () => {
  await postWorkspace({ name: 'Message Team', slug: 'msg-team' });
  await postProject('msg-team', { name: 'Web', key: 'WEB' });
  const createdChannel = await fetch(
    'http://api.example.invalid/api/workspaces/msg-team/projects/WEB/channels',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'general' }),
    },
  );
  const channel = (await createdChannel.json()) as { id: string };
  const clientMsgId = '019a8f00-0000-7000-8000-000000000111';
  const post = () =>
    fetch(`http://api.example.invalid/api/channels/${channel.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientMsgId, body: 'hello' }),
    });

  const created = await post();
  expect(created.status).toBe(201);
  const message = (await created.json()) as { id: string; seq: string };
  expect(MessageSeq.safeParse(message.seq).success).toBe(true);
  const retry = await post();
  expect(retry.status).toBe(201);
  expect(await retry.json()).toMatchObject({ id: message.id, seq: message.seq });

  const page = await messagesList(channel.id, { limit: '50' });
  expect(page.messages).toHaveLength(1);
  expect(page.messages[0]).toMatchObject({ id: message.id, body: 'hello' });
  expect(page.hasMore).toBe(false);
});

it('answers the page around a message by its seq and by its id', async () => {
  await postWorkspace({ name: 'Around Team', slug: 'around-team' });
  await postProject('around-team', { name: 'Web', key: 'WEB' });
  const json = { method: 'POST', headers: { 'content-type': 'application/json' } };
  const created = await fetch(
    'http://api.example.invalid/api/workspaces/around-team/projects/WEB/channels',
    { ...json, body: JSON.stringify({ name: 'general' }) },
  );
  const { id: channelId } = (await created.json()) as { id: string };
  const ids: string[] = [];
  for (let count = 0; count < 8; count += 1) {
    const sent = await fetch(`http://api.example.invalid/api/channels/${channelId}/messages`, {
      ...json,
      body: JSON.stringify({ clientMsgId: uuidv7(), body: 'hello' }),
    });
    ids.push(((await sent.json()) as { id: string }).id);
  }

  const byId = await messagesList(channelId, { aroundMessageId: ids[3], limit: '4' });
  expect(byId.messages.map((message) => message.id)).toEqual(ids.slice(1, 5));
  expect(byId).toMatchObject({ hasMore: true, hasMoreAfter: true });
  expect(await messagesList(channelId, { aroundSeq: '4', limit: '4' })).toEqual(byId);
  await expect(messagesList(channelId, { aroundMessageId: uuidv7() })).rejects.toMatchObject({
    status: 404,
    body: { code: 'message.not_found' },
  });
});
it.each([
  ['a peer', false],
  ['a pull request, signed by the reader (UL-1044)', true],
])('counts unread messages and lets no own send jump over one of %s', async (_name, isPull) => {
  const slug = isPull ? 'unread-pull-team' : 'unread-team';
  await postWorkspace({ name: 'Unread Team', slug });
  await postProject(slug, { name: 'Web', key: 'WEB' });
  const createdChannel = await fetch(
    `http://api.example.invalid/api/workspaces/${slug}/projects/WEB/channels`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'general' }),
    },
  );
  const channel = (await createdChannel.json()) as { id: string };
  const foreign = '019a8f00-0000-7000-8000-000000000201';
  const own = '019a8f00-0000-7000-8000-000000000004';
  const message = (seq: number, authorId: string) => ({
    id: uuidv7(),
    seq,
    channelId: channel.id,
    authorId,
    clientMsgId: uuidv7(),
    body: `seeded ${String(seq)}`,
    createdAt: '2026-12-10T10:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  });
  const before = localStorage.getItem('api-mocks.messages');
  try {
    // Foreign 1, own 2, foreign 3: the count is two, not the seq distance three.
    const pullRequest = { number: 12, title: 'Add the checklist' };
    const third = isPull ? { ...message(3, own), pullRequest } : message(3, foreign);
    const seeded = [message(1, foreign), message(2, own), third];
    localStorage.setItem('api-mocks.messages', JSON.stringify([[channel.id, seeded]]));
    server.resetHandlers(...createApiHandlers());

    const list = async () => {
      const response = await fetch(
        `http://api.example.invalid/api/workspaces/${slug}/projects/WEB/channels`,
      );
      return (
        (await response.json()) as { id: string; lastReadSeq: string; unreadCount: number }[]
      )[0];
    };
    expect(await list()).toMatchObject({ lastReadSeq: '0', unreadCount: 2 });

    // Once a read-state row exists, foreign 3 blocks the next own send. (Without any row the
    // server's first-send exception starts the sender at the send's own seq instead.)
    const firstMark = await fetch(`http://api.example.invalid/api/channels/${channel.id}/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seq: '1' }),
    });
    expect(await firstMark.json()).toMatchObject({ lastReadSeq: '1', unreadCount: 1 });

    const postOwn = await fetch(`http://api.example.invalid/api/channels/${channel.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientMsgId: uuidv7(), body: 'mine' }),
    });
    expect(postOwn.status).toBe(201);
    expect(await list()).toMatchObject({ lastReadSeq: '1', unreadCount: 1 });

    const mark = await fetch(`http://api.example.invalid/api/channels/${channel.id}/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seq: '4' }),
    });
    expect(await mark.json()).toMatchObject({ lastReadSeq: '4', unreadCount: 0 });

    const nextOwn = await fetch(`http://api.example.invalid/api/channels/${channel.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientMsgId: uuidv7(), body: 'mine again' }),
    });
    expect(nextOwn.status).toBe(201);
    expect(await list()).toMatchObject({ lastReadSeq: '5', unreadCount: 0 });
  } finally {
    if (before === null) localStorage.removeItem('api-mocks.messages');
    else localStorage.setItem('api-mocks.messages', before);
    server.resetHandlers(...createApiHandlers());
  }
});

it("mirrors the server's first-send exception when no read-state row exists", async () => {
  await postWorkspace({ name: 'First Send Team', slug: 'first-send-team' });
  await postProject('first-send-team', { name: 'Web', key: 'WEB' });
  const createdChannel = await fetch(
    'http://api.example.invalid/api/workspaces/first-send-team/projects/WEB/channels',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'general' }),
    },
  );
  const channel = (await createdChannel.json()) as { id: string };
  const before = localStorage.getItem('api-mocks.messages');
  try {
    localStorage.setItem(
      'api-mocks.messages',
      JSON.stringify([
        [
          channel.id,
          [
            {
              id: uuidv7(),
              seq: 1,
              channelId: channel.id,
              authorId: '019a8f00-0000-7000-8000-000000000201',
              clientMsgId: uuidv7(),
              body: 'foreign history',
              createdAt: '2026-12-10T10:00:00.000Z',
              version: 1,
              editedAt: null,
              deletedAt: null,
              deletedByModerator: false,
            },
          ],
        ],
      ]),
    );
    server.resetHandlers(...createApiHandlers());

    const response = await fetch(`http://api.example.invalid/api/channels/${channel.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientMsgId: uuidv7(), body: 'first own send' }),
    });
    expect(response.status).toBe(201);
    const list = await fetch(
      'http://api.example.invalid/api/workspaces/first-send-team/projects/WEB/channels',
    );
    expect(
      ((await list.json()) as { lastReadSeq: string; unreadCount: number }[])[0],
    ).toMatchObject({ lastReadSeq: '2', unreadCount: 0 });
  } finally {
    if (before === null) localStorage.removeItem('api-mocks.messages');
    else localStorage.setItem('api-mocks.messages', before);
    server.resetHandlers(...createApiHandlers());
  }
});

it('edits an own message, rejects edits by others and stale versions', async () => {
  await postWorkspace({ name: 'Edit Team', slug: 'edit-team' });
  await postProject('edit-team', { name: 'Web', key: 'WEB' });
  const createdChannel = await fetch(
    'http://api.example.invalid/api/workspaces/edit-team/projects/WEB/channels',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'general' }),
    },
  );
  const channel = (await createdChannel.json()) as { id: string };
  const post = () =>
    fetch(`http://api.example.invalid/api/channels/${channel.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientMsgId: uuidv7(), body: 'hello' }),
    });

  const created = await post();
  expect(created.status).toBe(201);
  const message = (await created.json()) as { id: string; version: number };

  const patch = (messageId: string, version: number, body: string) =>
    fetch(`http://api.example.invalid/api/channels/${channel.id}/messages/${messageId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body, version }),
    });

  const edited = await patch(message.id, message.version, 'edited');
  expect(edited.status).toBe(200);
  const updated = (await edited.json()) as {
    body: string;
    version: number;
    editedAt: string | null;
  };
  expect(updated.body).toBe('edited');
  expect(updated.version).toBe(2);
  expect(updated.editedAt).not.toBeNull();

  const stale = await patch(message.id, message.version, 'again');
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: 'message.version_conflict' });

  // Simulate a message owned by someone else by reloading the handler set from localStorage
  // with a changed authorId. This proves the stateful mock classifies authorship like the api.
  const messagesKey = 'api-mocks.messages';
  const before = localStorage.getItem(messagesKey);
  try {
    const map = new Map<string, unknown>(JSON.parse(before ?? '[]') as [string, unknown][]);
    const list = (map.get(channel.id) as { authorId: string }[] | undefined) ?? [];
    const hijacked = list.find((item) => item.authorId === ADA_ID);
    if (hijacked) hijacked.authorId = '00000000-0000-7000-8000-000000000009';
    localStorage.setItem(messagesKey, JSON.stringify([...map.entries()]));
    server.resetHandlers(...createApiHandlers());

    const forbidden = await patch(message.id, updated.version, 'hijacked');
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ code: 'message.edit_forbidden' });
  } finally {
    if (before === null) localStorage.removeItem(messagesKey);
    else localStorage.setItem(messagesKey, before);
    server.resetHandlers(...createApiHandlers());
  }

  const list = await messagesList(channel.id, { limit: '50' });
  expect(list.messages).toHaveLength(1);
  expect(list.messages[0]).toMatchObject({ body: 'edited', version: 2 });
});

it('updates the public channel roster and protects its last admin (UL-464)', async () => {
  await postWorkspace({ name: 'Role Team', slug: 'role-team' });
  await postProject('role-team', { name: 'Web', key: 'WEB' });
  const base = 'http://api.example.invalid/api/workspaces/role-team';
  const created = await fetch(`${base}/projects/WEB/channels`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'releases', type: 'PUBLIC' }),
  });
  const channel = ChannelResponseSchema.parse(await created.json());
  const url = `${base}/channels/${channel.id}/members`;
  const roster = async () => ChannelMembersResponseSchema.parse(await (await fetch(url)).json());
  const patchRole = (userId: string, role: 'ADMIN' | 'MEMBER') =>
    fetch(`${url}/${userId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role }),
    });

  const initial = await roster();
  const admin = initial.members.find(({ role }) => role === 'ADMIN')!;
  const member = initial.members.find(({ role }) => role === 'MEMBER')!;
  expect(initial.canInvite).toBe(false);
  const conflict = await patchRole(admin.userId, 'MEMBER');
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ code: 'channel.last_admin' });

  expect((await patchRole(member.userId, 'ADMIN')).status).toBe(204);
  expect((await roster()).members).toContainEqual({ ...member, role: 'ADMIN' });
  expect((await patchRole(member.userId, 'MEMBER')).status).toBe(204);
  expect((await roster()).members).toContainEqual(member);
});

it('derives canManageChannel from the private roster after a self-demotion (UL-464)', async () => {
  await postWorkspace({ name: 'Demote Team', slug: 'demote-team' });
  await postProject('demote-team', { name: 'Web', key: 'WEB' });
  const base = 'http://api.example.invalid/api/workspaces/demote-team';
  const send = (method: string, url: string, body: unknown) =>
    fetch(url, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const created = await send('POST', `${base}/projects/WEB/channels`, {
    name: 'secret',
    type: 'PRIVATE',
  });
  const channel = ChannelResponseSchema.parse(await created.json());
  const members = `${base}/channels/${channel.id}/members`;
  const canManage = async () =>
    ((await (await getChannel('demote-team', channel.id)).json()) as { canManageChannel: boolean })
      .canManageChannel;

  expect(await canManage()).toBe(true);
  const { members: before, inviteCandidates } = ChannelMembersResponseSchema.parse(
    await (await fetch(members)).json(),
  );
  const self = before[0]!;
  const recipient = inviteCandidates[0]!;
  const invite = ChannelInviteResponseSchema.parse(
    await (
      await send('POST', `${base}/channels/${channel.id}/invites`, {
        recipientId: recipient.userId,
      })
    ).json(),
  );
  await fetch(`${base}/channels/${channel.id}/invites/${invite.id}/accept`, { method: 'POST' });
  expect((await send('PATCH', `${members}/${recipient.userId}`, { role: 'ADMIN' })).status).toBe(
    204,
  );
  expect((await send('PATCH', `${members}/${self.userId}`, { role: 'MEMBER' })).status).toBe(204);

  expect(await canManage()).toBe(false);
  expect((await patchChannel('demote-team', channel.id, { name: 'renamed' })).status).toBe(403);
});

it('lets a workspace MEMBER who is channel admin manage the channel, by the roster (UL-464)', async () => {
  await postWorkspace({ name: 'Member Admin Team', slug: 'member-admin' });
  await postProject('member-admin', { name: 'Web', key: 'WEB' });
  const base = 'http://api.example.invalid/api/workspaces/member-admin';
  const member = { authorization: 'Bearer msw-member-token' };
  const send = (method: string, url: string, body: unknown) =>
    fetch(url, {
      method,
      headers: { ...member, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const create = async (name: string, type: 'PUBLIC' | 'PRIVATE') =>
    ChannelResponseSchema.parse(
      await (await send('POST', `${base}/projects/WEB/channels`, { name, type })).json(),
    );
  const detail = async (channelId: string) =>
    (await (await fetch(`${base}/channels/${channelId}`, { headers: member })).json()) as {
      canManageChannel: boolean;
    };
  const roster = async (channelId: string) =>
    ChannelMembersResponseSchema.parse(
      await (await fetch(`${base}/channels/${channelId}/members`, { headers: member })).json(),
    );

  // The workspace MEMBER created both channels and is their channel ADMIN.
  const secret = await create('secret', 'PRIVATE');
  const releases = await create('releases', 'PUBLIC');
  expect((await detail(secret.id)).canManageChannel).toBe(true);
  expect((await detail(releases.id)).canManageChannel).toBe(true);
  const { inviteCandidates, canInvite } = await roster(secret.id);
  expect(canInvite).toBe(true);
  const recipient = inviteCandidates[0]!;
  const invite = ChannelInviteResponseSchema.parse(
    await (
      await send('POST', `${base}/channels/${secret.id}/invites`, { recipientId: recipient.userId })
    ).json(),
  );
  await fetch(`${base}/channels/${secret.id}/invites/${invite.id}/accept`, {
    method: 'POST',
    headers: member,
  });
  expect(
    (
      await send('PATCH', `${base}/channels/${secret.id}/members/${recipient.userId}`, {
        role: 'ADMIN',
      })
    ).status,
  ).toBe(204);

  // Demoted in the PUBLIC channel, the workspace MEMBER loses its management and role changes.
  const publicMembers = (await roster(releases.id)).members;
  const self = publicMembers.find(({ role }) => role === 'ADMIN')!;
  const other = publicMembers.find(({ role }) => role === 'MEMBER')!;
  const rolePath = (userId: string) => `${base}/channels/${releases.id}/members/${userId}`;
  expect((await send('PATCH', rolePath(other.userId), { role: 'ADMIN' })).status).toBe(204);
  expect((await send('PATCH', rolePath(self.userId), { role: 'MEMBER' })).status).toBe(204);
  expect((await detail(releases.id)).canManageChannel).toBe(false);
  expect((await send('PATCH', rolePath(other.userId), { role: 'MEMBER' })).status).toBe(403);

  // An archived channel is managed by nobody.
  expect((await patchChannel('member-admin', secret.id, { archived: true }, member)).status).toBe(
    200,
  );
  expect((await detail(secret.id)).canManageChannel).toBe(false);
});

it('keeps a private channel roster: invite, accept, remove (UL-179)', async () => {
  await postWorkspace({ name: 'Private Team', slug: 'private-team' });
  await postProject('private-team', { name: 'Web', key: 'WEB' });
  const base = 'http://api.example.invalid/api/workspaces/private-team';
  const json = (body: unknown) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const created = await fetch(
    `${base}/projects/WEB/channels`,
    json({ name: 'secret', type: 'PRIVATE' }),
  );
  const channel = ChannelResponseSchema.parse(await created.json());
  const roster = async () =>
    ChannelMembersResponseSchema.parse(
      await (await fetch(`${base}/channels/${channel.id}/members`)).json(),
    );

  const before = await roster();
  expect(before.members).toEqual([expect.objectContaining({ role: 'ADMIN', canRemove: false })]);
  const recipient = before.inviteCandidates[0]!;

  const invited = await fetch(
    `${base}/channels/${channel.id}/invites`,
    json({ recipientId: recipient.userId }),
  );
  expect(invited.status).toBe(201);
  const invite = ChannelInviteResponseSchema.parse(await invited.json());
  const accepted = await fetch(`${base}/channels/${channel.id}/invites/${invite.id}/accept`, {
    method: 'POST',
  });
  expect(accepted.status).toBe(200);
  expect((await roster()).members).toContainEqual(
    expect.objectContaining({ userId: recipient.userId, role: 'MEMBER', canRemove: true }),
  );

  const again = await fetch(
    `${base}/channels/${channel.id}/invites`,
    json({ recipientId: recipient.userId }),
  );
  expect(again.status).toBe(409);
  expect(await again.json()).toMatchObject({ code: 'channel.invite_already_member' });

  const remove = () =>
    fetch(`${base}/channels/${channel.id}/members/${recipient.userId}`, { method: 'DELETE' });
  expect((await remove()).status).toBe(204);
  const gone = await remove();
  expect(gone.status).toBe(404);
  expect(await gone.json()).toMatchObject({ code: 'channel.member_not_found' });
});

// Workspace operations share an in-memory list, so each test uses its own slug.
function postWorkspace(body: unknown): Promise<Response> {
  return fetch('http://api.example.invalid/api/workspaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

it('creates a workspace and returns it in the list', async () => {
  const created = await postWorkspace({ name: '  Team One  ', slug: 'team-one' });
  expect(created.status).toBe(201);
  const workspace: unknown = await created.json();
  expect(workspace).toMatchObject({ name: 'Team One', slug: 'team-one' });

  const list = await fetch('http://api.example.invalid/api/workspaces');
  expect(await list.json()).toContainEqual(workspace);

  const bySlug = await fetch('http://api.example.invalid/api/workspaces/team-one');
  expect(bySlug.status).toBe(200);
  expect(await bySlug.json()).toEqual(
    Object.assign({}, workspace, { role: 'OWNER', canCreateProject: true, aiEnabled: true }),
  );
});

it('answers 409 with a slug issue when the slug is taken', async () => {
  await postWorkspace({ name: 'Team Two', slug: 'team-two' });
  const conflict = await postWorkspace({ name: 'Another name', slug: 'team-two' });

  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({
    statusCode: 409,
    issues: [{ path: 'slug' }],
  });
});

it('answers 400 with field issues for a slug the contract rejects', async () => {
  for (const slug of ['Bad Slug', '-edge-', 'create']) {
    const response = await postWorkspace({ name: 'Team', slug });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ statusCode: 400, issues: [{ path: 'slug' }] });
  }
});

it('keeps an invite usable across a fresh handler set (a new page load)', async () => {
  await postWorkspace({ name: 'Invite Team', slug: 'invite-team' });
  const created = await fetch('http://api.example.invalid/api/workspaces/invite-team/invites', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'MEMBER' }),
  });
  const { token } = (await created.json()) as { token: string };

  // A full page load starts mocks from scratch; the invite must survive it.
  server.resetHandlers(...createApiHandlers());
  try {
    const call = (route: 'preview' | 'accept') =>
      fetch(`http://api.example.invalid/api/invites/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });
    const invite = await call('preview');
    expect(invite.status).toBe(200);
    expect(await invite.json()).toMatchObject({ workspaceName: 'Invite Team', role: 'MEMBER' });

    const accept = await call('accept');
    expect(accept.status).toBe(200);
    expect(await accept.json()).toMatchObject({ outcome: 'joined' });
    const dead = await call('preview');
    expect(dead.status).toBe(410);
    expect(await dead.json()).toMatchObject({ code: 'invite.consumed' });
  } finally {
    server.resetHandlers(...createApiHandlers());
  }
});

it('keeps a private channel invitation usable across a fresh handler set (UL-179)', async () => {
  await postWorkspace({ name: 'Private Link Team', slug: 'private-link-team' });
  await postProject('private-link-team', { name: 'Web', key: 'WEB' });
  const base = 'http://api.example.invalid/api/workspaces/private-link-team';
  const created = await fetch(`${base}/projects/WEB/channels`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'link', type: 'PRIVATE' }),
  });
  const channel = ChannelResponseSchema.parse(await created.json());
  const roster = await fetch(`${base}/channels/${channel.id}/members`);
  const [recipient] = ChannelMembersResponseSchema.parse(await roster.json()).inviteCandidates;
  const invited = await fetch(`${base}/channels/${channel.id}/invites`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ recipientId: recipient!.userId }),
  });
  const invite = ChannelInviteResponseSchema.parse(await invited.json());

  // The copied link opened in a new tab: a full page load starts mocks from scratch.
  server.resetHandlers(...createApiHandlers());
  try {
    const accept = () =>
      fetch(`${base}/channels/${channel.id}/invites/${invite.id}/accept`, { method: 'POST' });
    expect((await accept()).status).toBe(200);
    const members = await fetch(`${base}/channels/${channel.id}/members`);
    expect(ChannelMembersResponseSchema.parse(await members.json()).members).toContainEqual(
      expect.objectContaining({ userId: recipient!.userId, role: 'MEMBER' }),
    );
    // Spent: the same link answers 404, like the api.
    expect((await accept()).status).toBe(404);
  } finally {
    server.resetHandlers(...createApiHandlers());
  }
});

it('returns a refreshed access token', async () => {
  const response = await fetch('http://api.example.invalid/api/auth/refresh', { method: 'POST' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ accessToken: 'msw-refreshed-token' });
});

it('returns the current user', async () => {
  const response = await fetch('http://api.example.invalid/api/auth/me');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    id: '019a8f00-0000-7000-8000-000000000004',
    name: 'Ada',
    email: 'ada@example.com',
    tz: 'Europe/Berlin',
    locale: null,
    emailVerified: true,
  });
});

// PATCH /api/users/me is mocked by hand: the handler must update the user the me route serves.
it('updates the current user and refuses a zone outside the IANA list', async () => {
  const patch = (body: unknown) =>
    fetch('http://api.example.invalid/api/users/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  try {
    const refused = await patch({ tz: 'Mars/Olympus' });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ issues: [{ path: 'tz' }] });

    const saved = await patch({ name: ' Grace ', tz: 'UTC' });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ name: 'Grace', tz: 'UTC' });

    const me = await fetch('http://api.example.invalid/api/auth/me');
    expect(await me.json()).toMatchObject({ name: 'Grace', tz: 'UTC' });
  } finally {
    // The user lives in the handler set: a new set starts from the default again.
    server.resetHandlers(...createApiHandlers());
  }
  const fresh = await fetch('http://api.example.invalid/api/auth/me');
  expect(await fresh.json()).toMatchObject({ name: 'Ada', tz: 'Europe/Berlin' });
});

// Email verification is mocked by hand: the generated factories answer random data, and the
// screens need deterministic outcomes. Token state lives in memory for the whole test file (like the workspace list), so each test
// below relies on its own token or its own resend session key.
function postVerifyEmail(body: unknown): Promise<Response> {
  return fetch('http://api.example.invalid/api/auth/verify-email', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function postResend(accessToken: string): Promise<Response> {
  return fetch('http://api.example.invalid/api/auth/verify-email/resend', {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}` },
  });
}

it('confirms a fresh token once and reads it as used on the second open', async () => {
  const first = await postVerifyEmail({ token: 'valid' });
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ status: 'confirmed' });

  const second = await postVerifyEmail({ token: 'valid' });
  expect(second.status).toBe(409);
});

it('answers 409 for a token that was already used', async () => {
  const response = await postVerifyEmail({ token: 'used' });
  expect(response.status).toBe(409);
});

it('answers 410 for an expired or unknown link', async () => {
  for (const token of ['expired', 'no-such-token']) {
    const response = await postVerifyEmail({ token });
    expect(response.status).toBe(410);
  }
});

it('answers 400 with a token issue when the token is missing', async () => {
  const response = await postVerifyEmail({});
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ statusCode: 400, issues: [{ path: 'token' }] });
});

it('resends the letter and reports the wait before the next one', async () => {
  const response = await postResend('session-one');
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ resendAfterSeconds: 60 });
});

it('limits the resend frequency per session and says how long to wait', async () => {
  await postResend('session-two');
  const limited = await postResend('session-two');

  expect(limited.status).toBe(429);
  const body: unknown = await limited.json();
  expect(body).toMatchObject({ statusCode: 429 });
  expect((body as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(0);
  expect((body as { retryAfterSeconds: number }).retryAfterSeconds).toBeLessThanOrEqual(60);
});

it('does not share the resend limit between sessions', async () => {
  const response = await postResend('session-three');
  expect(response.status).toBe(202);
});

// Project mocks mirror the UL-146 contract: the list is a bare array and the create right
// comes from the workspace details (role/canCreateProject). State is in memory for the whole
// test file (and localStorage across handler resets), so each test owns a slug.
const MEMBER_HEADERS = { authorization: 'Bearer msw-member-token' };

function getProjects(slug: string, headers?: HeadersInit): Promise<Response> {
  return fetch(`http://api.example.invalid/api/workspaces/${slug}/projects`, { headers });
}

function getProject(slug: string, key: string): Promise<Response> {
  return fetch(`http://api.example.invalid/api/workspaces/${slug}/projects/${key}`);
}

function postProject(slug: string, body: unknown, headers?: HeadersInit): Promise<Response> {
  const mergedHeaders = new Headers(headers);
  mergedHeaders.set('content-type', 'application/json');
  return fetch(`http://api.example.invalid/api/workspaces/${slug}/projects`, {
    method: 'POST',
    headers: mergedHeaders,
    body: JSON.stringify(body),
  });
}

it('lists no projects of a fresh workspace and allows creating them', async () => {
  await postWorkspace({ name: 'Project Team Empty', slug: 'proj-empty' });

  const response = await getProjects('proj-empty');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([]);
});

it('creates a project, returns it in the list and by key', async () => {
  await postWorkspace({ name: 'Project Team One', slug: 'proj-one' });
  const created = await postProject('proj-one', {
    name: '  Web Site  ',
    key: 'WEB',
    description: '  Marketing site ',
  });
  expect(created.status).toBe(201);
  const project: unknown = await created.json();
  expect(project).toMatchObject({ name: 'Web Site', key: 'WEB', description: 'Marketing site' });
  // The mock records workspaceSlug internally; it must not leak into the response.
  expect(project).not.toHaveProperty('workspaceSlug');
  expect(project).not.toHaveProperty('role');

  const list = await getProjects('proj-one');
  expect(await list.json()).toEqual([project]);

  const byKey = await getProject('proj-one', 'WEB');
  expect(byKey.status).toBe(200);
  expect(await byKey.json()).toEqual(
    Object.assign({}, project, {
      canEditProject: true,
      memberRole: 'ADMIN',
      canManageMembers: true,
      canReadTasks: true,
      canLeaveProject: true,
    }),
  );
});

it('lists projects by name like the api: case-insensitive, Cyrillic first, then by key', async () => {
  await postWorkspace({ name: 'Project Team Sorted', slug: 'proj-sorted' });
  // Created in key order, which is the reverse of the name order.
  for (const [key, name] of [
    ['SAME1', 'same'],
    ['SAME2', 'Same'],
    ['UF', 'Жук'],
    ['VE', 'ежи'],
    ['WD', 'Ёлка'],
    ['XC', 'charlie'],
    ['YB', 'Beta'],
    ['ZA', 'alpha'],
  ]) {
    await postProject('proj-sorted', { name, key });
  }

  const list = (await (await getProjects('proj-sorted')).json()) as { name: string }[];
  expect(list.map(({ name }) => name)).toEqual([
    'ежи',
    'Ёлка',
    'Жук',
    'alpha',
    'Beta',
    'charlie',
    'same',
    'Same',
  ]);
});

it('answers 409 with a key issue when the key is taken in that workspace', async () => {
  await postWorkspace({ name: 'Project Team Two', slug: 'proj-two' });
  await postProject('proj-two', { name: 'Web', key: 'WEB' });
  const conflict = await postProject('proj-two', { name: 'Other Web', key: 'WEB' });

  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({
    statusCode: 409,
    issues: [{ path: 'key' }],
  });
});

it('allows the same key in a different workspace', async () => {
  await postWorkspace({ name: 'Project Team Three', slug: 'proj-three' });
  const created = await postProject('proj-three', { name: 'Web', key: 'WEB' });
  expect(created.status).toBe(201);
});

it('answers 404 when creating a project in a workspace that does not exist', async () => {
  const response = await postProject('proj-missing', { name: 'Web', key: 'WEB' });
  expect(response.status).toBe(404);
});

it('answers 400 with field issues the contract can point at', async () => {
  await postWorkspace({ name: 'Project Team Four', slug: 'proj-four' });

  const badKey = await postProject('proj-four', { name: 'Web', key: 'web' });
  expect(badKey.status).toBe(400);
  expect(await badKey.json()).toMatchObject({ statusCode: 400, issues: [{ path: 'key' }] });

  const noName = await postProject('proj-four', { name: '   ', key: 'WEB' });
  expect(noName.status).toBe(400);
  expect(await noName.json()).toMatchObject({ statusCode: 400, issues: [{ path: 'name' }] });
});

it('answers 400 above the contract limits (name 80, description 1000)', async () => {
  await postWorkspace({ name: 'Project Team Limits', slug: 'proj-limits' });

  const longName = await postProject('proj-limits', { name: 'n'.repeat(81), key: 'WEB' });
  expect(longName.status).toBe(400);
  expect(await longName.json()).toMatchObject({ statusCode: 400, issues: [{ path: 'name' }] });

  const longDesc = await postProject('proj-limits', {
    name: 'Web',
    key: 'WEB',
    description: 'd'.repeat(1001),
  });
  expect(longDesc.status).toBe(400);
  expect(await longDesc.json()).toMatchObject({
    statusCode: 400,
    issues: [{ path: 'description' }],
  });
});

it('answers 404 for an unknown project key and for an unknown workspace', async () => {
  await postWorkspace({ name: 'Project Team Five', slug: 'proj-five' });
  await postProject('proj-five', { name: 'Web', key: 'WEB' });

  expect((await getProject('proj-five', 'APP')).status).toBe(404);
  expect((await getProjects('proj-missing')).status).toBe(404);
  expect((await getProject('proj-missing', 'WEB')).status).toBe(404);
});

it('keeps the list readable for a member but reports canCreateProject and forbids POST', async () => {
  await postWorkspace({ name: 'Project Team Member', slug: 'proj-member' });
  await postProject('proj-member', { name: 'Web', key: 'WEB' });

  // The list is the same for any authenticated caller; the right lives in workspace details.
  const list = await getProjects('proj-member', MEMBER_HEADERS);
  expect(await list.json()).toMatchObject([{ key: 'WEB' }]);

  const details = await fetch('http://api.example.invalid/api/workspaces/proj-member', {
    headers: MEMBER_HEADERS,
  });
  expect(await details.json()).toMatchObject({ role: 'MEMBER', canCreateProject: false });

  const denied = await postProject('proj-member', { name: 'Web2', key: 'WEB2' }, MEMBER_HEADERS);
  expect(denied.status).toBe(403);
});

it('stores an empty description as an empty string', async () => {
  await postWorkspace({ name: 'Project Team Six', slug: 'proj-six' });
  const created = await postProject('proj-six', { name: 'App', key: 'APP', description: '' });
  expect(await created.json()).toMatchObject({ description: '' });

  const absent = await postProject('proj-six', { name: 'Api', key: 'API' });
  expect(await absent.json()).toMatchObject({ description: '' });
});

it('keeps projects usable across a fresh handler set (a new page load)', async () => {
  await postWorkspace({ name: 'Project Team Seven', slug: 'proj-seven' });
  await postProject('proj-seven', { name: 'Web', key: 'WEB' });

  // A full page load starts mocks from scratch; the project must survive it.
  server.resetHandlers(...createApiHandlers());
  try {
    const project = await getProject('proj-seven', 'WEB');
    expect(project.status).toBe(200);
    expect(await project.json()).toMatchObject({ name: 'Web', key: 'WEB' });

    const list = await getProjects('proj-seven');
    expect(await list.json()).toMatchObject([{ key: 'WEB' }]);
  } finally {
    server.resetHandlers(...createApiHandlers());
  }
});

function getChannel(slug: string, channelId: string): Promise<Response> {
  return fetch(`http://api.example.invalid/api/workspaces/${slug}/channels/${channelId}`);
}

function patchChannel(
  slug: string,
  channelId: string,
  body: unknown,
  headers?: HeadersInit,
): Promise<Response> {
  const mergedHeaders = new Headers(headers);
  mergedHeaders.set('content-type', 'application/json');
  return fetch(`http://api.example.invalid/api/workspaces/${slug}/channels/${channelId}`, {
    method: 'PATCH',
    headers: mergedHeaders,
    body: JSON.stringify(body),
  });
}

it('updates a channel and persists the change across GET requests', async () => {
  await postWorkspace({ name: 'Patch Team', slug: 'patch-team' });
  await postProject('patch-team', { name: 'Web', key: 'WEB' });
  const created = await fetch(
    'http://api.example.invalid/api/workspaces/patch-team/projects/WEB/channels',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'General' }),
    },
  );
  const { id } = (await created.json()) as { id: string };

  const patched = await patchChannel('patch-team', id, { name: '  Patched  ', description: 'D' });
  expect(patched.status).toBe(200);
  expect(await patched.json()).toMatchObject({ name: 'Patched', description: 'D' });

  const detail = await getChannel('patch-team', id);
  expect(await detail.json()).toMatchObject({ name: 'Patched', description: 'D' });
});

it('answers 409 when patching to a name taken in the workspace', async () => {
  await postWorkspace({ name: 'Conflict Team', slug: 'conflict-team' });
  await postProject('conflict-team', { name: 'Web', key: 'WEB' });
  const first = await fetch(
    'http://api.example.invalid/api/workspaces/conflict-team/projects/WEB/channels',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'First' }),
    },
  );
  const { id } = (await first.json()) as { id: string };
  await fetch('http://api.example.invalid/api/workspaces/conflict-team/projects/WEB/channels', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Second' }),
  });

  const conflict = await patchChannel('conflict-team', id, { name: 'second' });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({
    statusCode: 409,
    code: 'channel.name_taken',
    issues: [{ path: 'name', code: 'channel.name_taken' }],
  });
});

it('compares channel names like the api lower(): case only, ё stays apart from е', async () => {
  await postWorkspace({ name: 'Lower Team', slug: 'lower-team' });
  await postProject('lower-team', { name: 'Web', key: 'WEB' });
  const channels = 'http://api.example.invalid/api/workspaces/lower-team/projects/WEB/channels';
  const post = (name: string) =>
    fetch(channels, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  const { id } = (await (await post('Ёлка')).json()) as { id: string };

  expect((await post('ёлка')).status).toBe(409);
  expect((await post('елка')).status).toBe(201);
  // Renaming a channel to another case of its own name is not a conflict.
  expect((await patchChannel('lower-team', id, { name: 'ЁЛКА' })).status).toBe(200);
});

it('answers a 400 with issue codes when the patch body is invalid', async () => {
  await postWorkspace({ name: 'Invalid Patch Team', slug: 'invalid-patch-team' });
  await postProject('invalid-patch-team', { name: 'Web', key: 'WEB' });
  const created = await fetch(
    'http://api.example.invalid/api/workspaces/invalid-patch-team/projects/WEB/channels',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'General' }),
    },
  );
  const { id } = (await created.json()) as { id: string };

  const invalid = await patchChannel('invalid-patch-team', id, { name: 'x'.repeat(81) });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({
    code: 'validation.failed',
    issues: [{ path: 'name', code: 'validation.too_long' }],
  });
});

it('archives a channel and forbids further updates', async () => {
  await postWorkspace({ name: 'Archive Mock Team', slug: 'archive-mock-team' });
  await postProject('archive-mock-team', { name: 'Web', key: 'WEB' });
  const created = await fetch(
    'http://api.example.invalid/api/workspaces/archive-mock-team/projects/WEB/channels',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'General' }),
    },
  );
  const { id } = (await created.json()) as { id: string };

  const archived = await patchChannel('archive-mock-team', id, { archived: true });
  expect(archived.status).toBe(200);
  const archivedBody = (await archived.json()) as { archivedAt: string | null };
  expect(archivedBody.archivedAt).not.toBeNull();

  const detail = (await getChannel('archive-mock-team', id)).json() as Promise<{
    archivedAt: string | null;
    canManageChannel: boolean;
  }>;
  expect((await detail).archivedAt).not.toBeNull();
  expect((await detail).canManageChannel).toBe(false);

  const rePatch = await patchChannel('archive-mock-team', id, { name: 'Renamed' });
  expect(rePatch.status).toBe(403);
});

it('answers a channel without a level of its own with the level of its project (UL-349)', async () => {
  await postWorkspace({ name: 'Level Mock Team', slug: 'level-mock-team' });
  await postProject('level-mock-team', { name: 'Web', key: 'WEB' });
  const project = 'http://api.example.invalid/api/workspaces/level-mock-team/projects/WEB';
  const send = (url: string, method: string, body?: unknown) =>
    fetch(url, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const created = await send(`${project}/channels`, 'POST', { name: 'General' });
  const { id } = (await created.json()) as { id: string };
  const channelLevel = `http://api.example.invalid/api/channels/${id}/notification-level`;
  const read = async (): Promise<unknown> => (await fetch(channelLevel)).json();

  expect(await read()).toEqual({ level: 'ALL', source: 'DEFAULT' });
  await send(`${project}/notification-level`, 'PUT', { level: 'NONE' });
  expect(await read()).toEqual({ level: 'NONE', source: 'PROJECT' });
  await send(channelLevel, 'PUT', { level: 'MENTIONS' });
  expect(await read()).toEqual({ level: 'MENTIONS', source: 'CHANNEL' });
  await send(channelLevel, 'DELETE');
  expect(await read()).toEqual({ level: 'NONE', source: 'PROJECT' });
});

it('opens channels in a project created while localStorage refuses writes', async () => {
  await postWorkspace({ name: 'Channel Team Storage', slug: 'chan-storage' });
  // Storage full or blocked: the project lives only in the in-memory map of this handler set.
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Quota exceeded', 'QuotaExceededError');
  });
  try {
    expect((await postProject('chan-storage', { name: 'Web', key: 'WEB' })).status).toBe(201);
    const channels = 'http://api.example.invalid/api/workspaces/chan-storage/projects/WEB/channels';
    expect((await fetch(channels)).status).toBe(200);
    const created = await fetch(channels, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'General' }),
    });
    expect(created.status).toBe(201);
  } finally {
    setItem.mockRestore();
  }
});

it('serves channel invitations from memory while localStorage refuses writes (UL-462)', async () => {
  await postWorkspace({ name: 'Invite Storage Team', slug: 'invite-storage' });
  await postProject('invite-storage', { name: 'Web', key: 'WEB' });
  const base = 'http://api.example.invalid/api/workspaces/invite-storage';
  const created = await fetch(`${base}/projects/WEB/channels`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'secret', type: 'PRIVATE' }),
  });
  const channel = ChannelResponseSchema.parse(await created.json());
  const invites = `${base}/channels/${channel.id}/invites`;
  const roster = ChannelMembersResponseSchema.parse(
    await (await fetch(`${base}/channels/${channel.id}/members`)).json(),
  );
  const [first, second] = roster.inviteCandidates;
  const invite = async (recipientId: string) => {
    const response = await fetch(invites, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ recipientId }),
    });
    expect(response.status).toBe(201);
    return ChannelInviteResponseSchema.parse(await response.json());
  };
  // Stored while storage still works: storage keeps it after the revocation below fails to save.
  const revoked = await invite(first!.userId);

  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Quota exceeded', 'QuotaExceededError');
  });
  try {
    expect((await fetch(`${invites}/${revoked.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await fetch(`${invites}/${revoked.id}/accept`, { method: 'POST' })).status).toBe(404);

    const unsaved = await invite(second!.userId);
    const listed = (await (await fetch(invites)).json()) as { id: string }[];
    expect(listed.map(({ id }) => id)).toEqual([unsaved.id]);
    expect((await fetch(`${invites}/${unsaved.id}/accept`, { method: 'POST' })).status).toBe(200);
  } finally {
    setItem.mockRestore();
  }
});

const MARIA_ID = '019a8f00-0000-7000-8000-000000000201';
const DMITRY_ID = '019a8f00-0000-7000-8000-000000000202';
const ADA_ID = '019a8f00-0000-7000-8000-000000000004';

function getMembers(slug: string, headers?: HeadersInit): Promise<Response> {
  return fetch(`http://api.example.invalid/api/workspaces/${slug}/members`, { headers });
}

function patchMemberRole(
  slug: string,
  userId: string,
  body: unknown,
  headers?: HeadersInit,
): Promise<Response> {
  const mergedHeaders = new Headers(headers);
  mergedHeaders.set('content-type', 'application/json');
  return fetch(`http://api.example.invalid/api/workspaces/${slug}/members/${userId}/role`, {
    method: 'PATCH',
    headers: mergedHeaders,
    body: JSON.stringify(body),
  });
}

it('seeds a roster of three with the caller as owner on first read', async () => {
  await postWorkspace({ name: 'Member Team One', slug: 'mem-one' });

  const response = await getMembers('mem-one');
  expect(response.status).toBe(200);
  const members = (await response.json()) as { userId: string; role: string }[];
  expect(members).toHaveLength(3);
  expect(members).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ userId: ADA_ID, name: 'Ada', role: 'OWNER' }),
      expect.objectContaining({ userId: MARIA_ID, role: 'ADMIN' }),
      expect.objectContaining({ userId: DMITRY_ID, role: 'MEMBER' }),
    ]),
  );
});

it('reports the member session as MEMBER in its own row', async () => {
  await postWorkspace({ name: 'Member Team Two', slug: 'mem-two' });

  const members = (await (await getMembers('mem-two', MEMBER_HEADERS)).json()) as {
    userId: string;
    role: string;
  }[];
  expect(members.find((member) => member.userId === ADA_ID)).toMatchObject({ role: 'MEMBER' });
});

it('lets the owner switch a member between ADMIN and MEMBER', async () => {
  await postWorkspace({ name: 'Member Team Three', slug: 'mem-three' });

  const demoted = await patchMemberRole('mem-three', MARIA_ID, { role: 'MEMBER' });
  expect(demoted.status).toBe(200);
  expect(await demoted.json()).toMatchObject({ userId: MARIA_ID, role: 'MEMBER' });

  const promoted = await patchMemberRole('mem-three', MARIA_ID, { role: 'ADMIN' });
  expect(promoted.status).toBe(200);

  const members = (await (await getMembers('mem-three')).json()) as {
    userId: string;
    role: string;
  }[];
  expect(members.find((member) => member.userId === MARIA_ID)).toMatchObject({ role: 'ADMIN' });
});

it('refuses role changes from a member session, for the owner row and to the same role', async () => {
  await postWorkspace({ name: 'Member Team Four', slug: 'mem-four' });

  const byMember = await patchMemberRole('mem-four', MARIA_ID, { role: 'MEMBER' }, MEMBER_HEADERS);
  expect(byMember.status).toBe(403);

  const ownerRow = await patchMemberRole('mem-four', ADA_ID, { role: 'MEMBER' });
  expect(ownerRow.status).toBe(403);

  const sameRole = await patchMemberRole('mem-four', MARIA_ID, { role: 'ADMIN' });
  expect(sameRole.status).toBe(403);
});

it('transfers the workspace once, answers a repeat the same and refuses everybody else', async () => {
  await postWorkspace({ name: 'Member Team Ten', slug: 'mem-ten' });
  const transfer = (userId: string, headers: HeadersInit = {}) =>
    fetch(`http://api.example.invalid/api/workspaces/mem-ten/members/${userId}/ownership`, {
      method: 'POST',
      headers,
    });

  expect((await transfer(MARIA_ID, MEMBER_HEADERS)).status).toBe(403);
  expect((await transfer(ADA_ID)).status).toBe(403);
  expect((await transfer('019a8f00-0000-7000-8000-000000000999')).status).toBe(404);
  for (const response of [await transfer(MARIA_ID), await transfer(MARIA_ID)]) {
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ userId: MARIA_ID, role: 'OWNER' });
  }
  expect((await transfer(DMITRY_ID)).status).toBe(403);
  const workspace = await fetch('http://api.example.invalid/api/workspaces/mem-ten');
  expect(await workspace.json()).toMatchObject({ role: 'ADMIN' });
});

it('answers 400 for a role outside the contract (OWNER is not assignable)', async () => {
  await postWorkspace({ name: 'Member Team Five', slug: 'mem-five' });

  const response = await patchMemberRole('mem-five', DMITRY_ID, { role: 'OWNER' });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ statusCode: 400 });
});

it('answers 404 for an unknown member and for an unknown workspace', async () => {
  await postWorkspace({ name: 'Member Team Six', slug: 'mem-six' });

  const unknownMember = await patchMemberRole('mem-six', '019a8f00-0000-7000-8000-000000000999', {
    role: 'MEMBER',
  });
  expect(unknownMember.status).toBe(404);

  const unknownWorkspace = await patchMemberRole('mem-missing', MARIA_ID, { role: 'MEMBER' });
  expect(unknownWorkspace.status).toBe(404);
  expect((await getMembers('mem-missing')).status).toBe(404);
});

it('keeps role changes readable across a fresh handler set (a new page load)', async () => {
  await postWorkspace({ name: 'Member Team Seven', slug: 'mem-seven' });
  await patchMemberRole('mem-seven', DMITRY_ID, { role: 'ADMIN' });

  server.resetHandlers(...createApiHandlers());
  try {
    const members = (await (await getMembers('mem-seven')).json()) as {
      userId: string;
      role: string;
    }[];
    expect(members.find((member) => member.userId === DMITRY_ID)).toMatchObject({
      role: 'ADMIN',
    });
  } finally {
    server.resetHandlers(...createApiHandlers());
  }
});

it('changes a role in one workspace only — a new workspace still gets the seeded roles', async () => {
  await postWorkspace({ name: 'Member Team Eight', slug: 'mem-eight' });
  await postWorkspace({ name: 'Member Team Nine', slug: 'mem-nine' });
  // Seed mem-eight, demote Maria there, and only then read mem-nine for the first time.
  await getMembers('mem-eight');
  expect((await patchMemberRole('mem-eight', MARIA_ID, { role: 'MEMBER' })).status).toBe(200);

  const members = (await (await getMembers('mem-nine')).json()) as {
    userId: string;
    role: string;
  }[];
  expect(members.find((member) => member.userId === MARIA_ID)).toMatchObject({ role: 'ADMIN' });
});

it('accepts the mock email code once per letter', async () => {
  const base = 'http://api.example.invalid/api/auth/email-link';
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const proof = { email: 'ada@example.com', code: MOCK_EMAIL_LINK_CODE };

  expect((await post('', { email: 'ada@example.com' })).status).toBe(202);
  expect((await post('/verify', proof)).status).toBe(200);
  expect((await post('/verify', proof)).status).toBe(400);
  expect((await post('', { email: 'Ada@example.com' })).status).toBe(202);
  expect((await post('/verify', proof)).status).toBe(200);
});

it('returns the mock return address of the address whose code is verified', async () => {
  const base = 'http://api.example.invalid/api/auth/email-link';
  const post = async (path: string, body: unknown) =>
    (
      await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    ).json() as Promise<unknown>;

  await post('', { email: 'a@example.com', next: '/invite/A' });
  await post('', { email: 'b@example.com', next: '/invite/B' });
  expect(await post('/verify', { email: 'A@example.com', code: MOCK_EMAIL_LINK_CODE })).toEqual({
    accessToken: 'msw-access-token',
    next: '/invite/A',
  });

  // A new letter without `next` forgets the old one.
  await post('', { email: 'b@example.com' });
  expect(await post('/verify', { email: 'b@example.com', code: MOCK_EMAIL_LINK_CODE })).toEqual({
    accessToken: 'msw-access-token',
  });
});

it('lists and opens only the groups the mock user is in, like the api', async () => {
  await postWorkspace({ name: 'Group Team', slug: 'group-team' });
  const maria = '019a8f00-0000-7000-8000-000000000201';
  const dmitry = '019a8f00-0000-7000-8000-000000000202';
  const created = await fetch(
    'http://api.example.invalid/api/workspaces/group-team/group-conversations',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userIds: [maria, dmitry] }),
    },
  );
  expect(created.status).toBe(201);
  const { channelId: ownId } = (await created.json()) as { channelId: string };

  // A group of two colleagues without the mock user, as another session would create it.
  const channelsKey = 'api-mocks.channels';
  const before = localStorage.getItem(channelsKey);
  const otherId = uuidv7();
  try {
    const map = new Map<string, unknown>(JSON.parse(before ?? '[]') as [string, unknown][]);
    map.set(otherId, {
      id: otherId,
      workspaceSlug: 'group-team',
      projectKey: null,
      name: '',
      description: '',
      type: 'GROUP',
      archivedAt: null,
      createdById: maria,
      groupMembers: [
        { userId: maria, name: 'Мария Соколова', active: true },
        { userId: dmitry, name: 'Дмитрий Лебедев', active: true },
      ],
    });
    localStorage.setItem(channelsKey, JSON.stringify([...map.entries()]));
    server.resetHandlers(...createApiHandlers());

    const list = await fetch(
      'http://api.example.invalid/api/workspaces/group-team/group-conversations',
    );
    expect(await list.json()).toEqual([
      {
        channelId: ownId,
        participants: [
          { userId: maria, name: 'Мария Соколова', active: true },
          { userId: dmitry, name: 'Дмитрий Лебедев', active: true },
        ],
        lastReadSeq: '0',
        unreadCount: 0,
        mentionCount: 0,
      },
    ]);
    const own = await fetch(
      `http://api.example.invalid/api/workspaces/group-team/channels/${ownId}`,
    );
    expect(await own.json()).toMatchObject({
      type: 'GROUP',
      groupParticipants: [{ userId: maria }, { userId: dmitry }],
    });
    const other = await fetch(
      `http://api.example.invalid/api/workspaces/group-team/channels/${otherId}`,
    );
    expect(other.status).toBe(404);
  } finally {
    if (before === null) localStorage.removeItem(channelsKey);
    else localStorage.setItem(channelsKey, before);
    server.resetHandlers(...createApiHandlers());
  }
});

it('lets the mock user leave a group, which then disappears from their list', async () => {
  await postWorkspace({ name: 'Leave Team', slug: 'leave-team' });
  const maria = '019a8f00-0000-7000-8000-000000000201';
  const dmitry = '019a8f00-0000-7000-8000-000000000202';
  const created = await fetch(
    'http://api.example.invalid/api/workspaces/leave-team/group-conversations',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userIds: [maria, dmitry] }),
    },
  );
  const { channelId } = (await created.json()) as { channelId: string };
  const leave = () =>
    fetch(`http://api.example.invalid/api/workspaces/leave-team/channels/${channelId}/leave`, {
      method: 'POST',
    });

  expect((await leave()).status).toBe(204);
  const list = await fetch(
    'http://api.example.invalid/api/workspaces/leave-team/group-conversations',
  );
  expect(await list.json()).toEqual([]);
  const details = await fetch(
    `http://api.example.invalid/api/workspaces/leave-team/channels/${channelId}`,
  );
  expect(details.status).toBe(404);
  expect((await leave()).status).toBe(404);
});

it('lets the mock user leave a private channel once, like the api, but not a public one', async () => {
  await postWorkspace({ name: 'Leave Private Team', slug: 'leave-private-team' });
  await postProject('leave-private-team', { name: 'Web', key: 'WEB' });
  const base = 'http://api.example.invalid/api/workspaces/leave-private-team';
  const create = async (type: 'PUBLIC' | 'PRIVATE') => {
    const created = await fetch(`${base}/projects/WEB/channels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `leave-${type.toLowerCase()}`, type }),
    });
    return ChannelResponseSchema.parse(await created.json());
  };
  const leave = (channelId: string) =>
    fetch(`${base}/channels/${channelId}/leave`, { method: 'POST' });
  const secret = await create('PRIVATE');
  const general = await create('PUBLIC');

  expect((await leave(secret.id)).status).toBe(204);
  // The only member left: nobody takes the admin role over, so the channel is archived.
  const details = await fetch(`${base}/channels/${secret.id}`);
  expect(ChannelResponseSchema.parse(await details.json()).archivedAt).not.toBeNull();
  expect((await leave(secret.id)).status).toBe(404);
  expect((await leave(general.id)).status).toBe(404);
});

it('answers 404 to reactions in a private channel the mock user has left (UL-246)', async () => {
  await postWorkspace({ name: 'React Private Team', slug: 'react-private-team' });
  await postProject('react-private-team', { name: 'Web', key: 'WEB' });
  const base = 'http://api.example.invalid/api/workspaces/react-private-team';
  const created = await fetch(`${base}/projects/WEB/channels`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'react-secret', type: 'PRIVATE' }),
  });
  const secret = ChannelResponseSchema.parse(await created.json());
  const posted = await fetch(`http://api.example.invalid/api/channels/${secret.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientMsgId: uuidv7(), body: 'before leaving' }),
  });
  const message = (await posted.json()) as { id: string };
  const react = (method: 'PUT' | 'DELETE') =>
    fetch(
      `http://api.example.invalid/api/channels/${secret.id}/messages/${message.id}/reactions/${encodeURIComponent('👍')}`,
      { method },
    );
  expect((await react('PUT')).status).toBe(200);

  expect((await fetch(`${base}/channels/${secret.id}/leave`, { method: 'POST' })).status).toBe(204);

  for (const method of ['PUT', 'DELETE'] as const) {
    const response = await react(method);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'channel.not_found' });
  }
});

it('lets channel managers delete others’ messages only in channels they can read (UL-478)', async () => {
  await postWorkspace({ name: 'Moderation Team', slug: 'moderation-team' });
  await postProject('moderation-team', { name: 'Web', key: 'WEB' });
  const createdChannel = await fetch(
    'http://api.example.invalid/api/workspaces/moderation-team/projects/WEB/channels',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'general' }),
    },
  );
  const channel = (await createdChannel.json()) as { id: string };
  const created = await fetch(`http://api.example.invalid/api/channels/${channel.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientMsgId: uuidv7(), body: 'theirs' }),
  });
  const message = (await created.json()) as { id: string };
  const remove = (channelId: string, messageId: string, headers: Record<string, string> = {}) =>
    fetch(`http://api.example.invalid/api/channels/${channelId}/messages/${messageId}`, {
      method: 'DELETE',
      headers,
    });

  const messagesKey = 'api-mocks.messages';
  const channelsKey = 'api-mocks.channels';
  const messagesBefore = localStorage.getItem(messagesKey);
  const channelsBefore = localStorage.getItem(channelsKey);
  const rostersKey = 'api-mocks.channel-rosters';
  const rostersBefore = localStorage.getItem(rostersKey);
  const other = '00000000-0000-7000-8000-000000000009';
  const groupId = uuidv7();
  const groupMessageId = uuidv7();
  const secondId = uuidv7();
  try {
    const messages = new Map<string, unknown>(
      JSON.parse(messagesBefore ?? '[]') as [string, unknown][],
    );
    const list = (messages.get(channel.id) as { id: string; authorId: string }[] | undefined) ?? [];
    const stored = list.find((item) => item.id === message.id)!;
    stored.authorId = other;
    list.push({ ...stored, id: secondId, seq: 2 } as (typeof list)[number]);
    // A group of two colleagues without the mock user, with a message of theirs.
    messages.set(groupId, [{ ...stored, id: groupMessageId, channelId: groupId, seq: 1 }]);
    localStorage.setItem(messagesKey, JSON.stringify([...messages.entries()]));
    const channels = new Map<string, unknown>(
      JSON.parse(channelsBefore ?? '[]') as [string, unknown][],
    );
    channels.set(groupId, {
      id: groupId,
      workspaceSlug: 'moderation-team',
      projectKey: null,
      name: '',
      description: '',
      type: 'GROUP',
      archivedAt: null,
      createdById: other,
      groupMembers: [
        { userId: other, name: 'Мария Соколова', active: true },
        { userId: uuidv7(), name: 'Дмитрий Лебедев', active: true },
      ],
    });
    localStorage.setItem(channelsKey, JSON.stringify([...channels.entries()]));
    // The mock user is a plain member of the channel, not its creator-admin.
    const roster = (role: 'ADMIN' | 'MEMBER') =>
      JSON.stringify([[channel.id, [{ userId: ADA_ID, name: 'Ada', role }]]]);
    localStorage.setItem(rostersKey, roster('MEMBER'));
    server.resetHandlers(...createApiHandlers());

    const asMember = await remove(channel.id, message.id, MEMBER_HEADERS);
    expect(asMember.status).toBe(403);
    expect(await asMember.json()).toMatchObject({ code: 'message.delete_forbidden' });

    const unreadable = await remove(groupId, groupMessageId);
    expect(unreadable.status).toBe(404);

    // A workspace admin manages a PUBLIC channel.
    const asOwner = await remove(channel.id, message.id);
    expect(asOwner.status).toBe(200);
    expect(await asOwner.json()).toMatchObject({ body: '', deletedByModerator: true });

    // A workspace member who is the channel admin moderates it too.
    localStorage.setItem(rostersKey, roster('ADMIN'));
    server.resetHandlers(...createApiHandlers());
    const asChannelAdmin = await remove(channel.id, secondId, MEMBER_HEADERS);
    expect(asChannelAdmin.status).toBe(200);
    expect(await asChannelAdmin.json()).toMatchObject({ body: '', deletedByModerator: true });
  } finally {
    if (rostersBefore === null) localStorage.removeItem(rostersKey);
    else localStorage.setItem(rostersKey, rostersBefore);
    if (messagesBefore === null) localStorage.removeItem(messagesKey);
    else localStorage.setItem(messagesKey, messagesBefore);
    if (channelsBefore === null) localStorage.removeItem(channelsKey);
    else localStorage.setItem(channelsKey, channelsBefore);
    server.resetHandlers(...createApiHandlers());
  }
});

// Task mocks (UL-461): stateful create/list/get/patch over localStorage like the messages. The
// state is file-wide, so the tests own the `task-team` slug and never reset other keys.
it('stores tasks and patches them with optimistic versions', async () => {
  await postWorkspace({ name: 'Task Team', slug: 'task-team' });
  await postProject('task-team', { name: 'Web', key: 'WEB' });
  const created = await fetch(
    'http://api.example.invalid/api/workspaces/task-team/projects/WEB/tasks',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Original', description: 'Details' }),
    },
  );
  expect(created.status).toBe(201);
  const task = TaskResponseSchema.parse(await created.json());
  expect(task).toMatchObject({ key: 'WEB-1', version: 1, status: 'TODO' });
  // Like the real create response for a task without a resolved source: no sourceMessage key.
  expect(task).not.toHaveProperty('sourceMessage');
  // The mock's internal routing fields never leave the mock.
  expect(task).not.toHaveProperty('workspaceSlug');
  expect(task).not.toHaveProperty('projectKey');

  const patch = (version: number, body: object) =>
    fetch(`http://api.example.invalid/api/workspaces/task-team/projects/WEB/tasks/${task.key}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version, ...body }),
    });

  const updated = await patch(1, { title: 'Updated' });
  expect(updated.status).toBe(200);
  expect(TaskResponseSchema.parse(await updated.json())).toMatchObject({
    title: 'Updated',
    description: 'Details',
    version: 2,
    // Detail quality: the source block is resolved (null without a linked message).
    sourceMessage: null,
  });

  const stale = await patch(1, { title: 'Too late' });
  expect(stale.status).toBe(409);
  expect(TaskVersionConflictResponseSchema.parse(await stale.json()).task).toMatchObject({
    title: 'Updated',
    version: 2,
  });

  const noop = await patch(2, { title: 'Updated' });
  expect(noop.status).toBe(200);
  expect(TaskResponseSchema.parse(await noop.json()).version).toBe(2);

  const cleared = await patch(2, { description: '' });
  expect(TaskResponseSchema.parse(await cleared.json())).toMatchObject({
    description: '',
    version: 3,
  });

  // The list is ordered by number, stripped of the internals, and pays no source resolution.
  const list = await fetch(
    'http://api.example.invalid/api/workspaces/task-team/projects/WEB/tasks',
  );
  expect(list.status).toBe(200);
  const items = (await list.json()) as Record<string, unknown>[];
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ key: 'WEB-1', title: 'Updated', version: 3 });
  expect(items[0]).not.toHaveProperty('sourceMessage');
  expect(items[0]).not.toHaveProperty('workspaceSlug');
  expect(items[0]).not.toHaveProperty('projectKey');

  // Detail GET resolves the source block like the api: null without a linked message.
  const detail = await fetch(
    'http://api.example.invalid/api/workspaces/task-team/projects/WEB/tasks/WEB-1',
  );
  expect(detail.status).toBe(200);
  expect(TaskResponseSchema.parse(await detail.json())).toMatchObject({
    title: 'Updated',
    version: 3,
    sourceMessage: null,
  });
});

it('patches priority and the deadline like the api, normalizing the offset (UL-279)', async () => {
  await postWorkspace({ name: 'Task Planning', slug: 'task-planning' });
  await postProject('task-planning', { name: 'Web', key: 'WEB' });
  const created = await fetch(
    'http://api.example.invalid/api/workspaces/task-planning/projects/WEB/tasks',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Plan me' }),
    },
  );
  expect(TaskResponseSchema.parse(await created.json())).toMatchObject({
    priority: 'MEDIUM',
    dueAt: null,
  });
  const patch = (version: number, body: object) =>
    fetch('http://api.example.invalid/api/workspaces/task-planning/projects/WEB/tasks/WEB-1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version, ...body }),
    });

  const set = await patch(1, { priority: 'HIGH', dueAt: '2026-12-20T18:00:00+03:00' });
  expect(TaskResponseSchema.parse(await set.json())).toMatchObject({
    priority: 'HIGH',
    dueAt: '2026-12-20T15:00:00.000Z',
    version: 2,
  });
  const sameInstant = await patch(2, { dueAt: '2026-12-20T15:00:00Z' });
  expect(TaskResponseSchema.parse(await sameInstant.json()).version).toBe(2);
  const cleared = await patch(2, { dueAt: null });
  expect(TaskResponseSchema.parse(await cleared.json())).toMatchObject({
    dueAt: null,
    version: 3,
  });
});

it('creates a task with the current profile name as its author', async () => {
  await postWorkspace({ name: 'Author Team', slug: 'author-team' });
  await postProject('author-team', { name: 'Web', key: 'WEB' });
  const postTask = (title: string) =>
    fetch('http://api.example.invalid/api/workspaces/author-team/projects/WEB/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title }),
    });
  try {
    const renamed = await fetch('http://api.example.invalid/api/users/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Grace' }),
    });
    expect(renamed.status).toBe(200);

    const created = await postTask('Authored task');
    expect(created.status).toBe(201);
    // Like the api reading the live user row: a rename before the POST shows in the author.
    expect(TaskResponseSchema.parse(await created.json()).author).toMatchObject({
      name: 'Grace',
    });
  } finally {
    // The user lives in the handler set: a new set starts from the default again.
    server.resetHandlers(...createApiHandlers());
  }

  const fresh = await postTask('Second task');
  expect(fresh.status).toBe(201);
  expect(TaskResponseSchema.parse(await fresh.json()).author).toMatchObject({ name: 'Ada' });
});

it('answers the renamed profile name as the author of an earlier task', async () => {
  await postWorkspace({ name: 'Rename Team', slug: 'rename-team' });
  await postProject('rename-team', { name: 'Web', key: 'WEB' });
  const tasksUrl = 'http://api.example.invalid/api/workspaces/rename-team/projects/WEB/tasks';
  try {
    const created = await fetch(tasksUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Written before the rename' }),
    });
    expect(created.status).toBe(201);
    const task = TaskResponseSchema.parse(await created.json());
    expect(task.author).toMatchObject({ name: 'Ada' });

    const renamed = await fetch('http://api.example.invalid/api/users/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Grace' }),
    });
    expect(renamed.status).toBe(200);

    // Like the api's `author` relation: every read resolves the live profile name.
    const one = await fetch(`${tasksUrl}/${task.key}`);
    expect(one.status).toBe(200);
    expect(TaskResponseSchema.parse(await one.json()).author).toEqual({
      id: task.author.id,
      name: 'Grace',
    });
    const list = await fetch(tasksUrl);
    expect(list.status).toBe(200);
    expect(TaskResponseSchema.array().parse(await list.json())[0]?.author).toEqual({
      id: task.author.id,
      name: 'Grace',
    });
  } finally {
    server.resetHandlers(...createApiHandlers());
  }
});

it('answers 404 for a foreign project prefix, a missing number and a missing project', async () => {
  await postWorkspace({ name: 'Task Team Two', slug: 'task-team-two' });
  await postProject('task-team-two', { name: 'Web', key: 'WEB' });
  await fetch('http://api.example.invalid/api/workspaces/task-team-two/projects/WEB/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Original' }),
  });
  const base = 'http://api.example.invalid/api/workspaces/task-team-two/projects';
  const patch = (url: string) =>
    fetch(url, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, title: 'x' }),
    });

  // WEB-1 exists, but not under these routes — the same 404 as a number nobody took.
  for (const url of [`${base}/WEB/tasks/PL-1`, `${base}/WEB/tasks/WEB-99`]) {
    const response = await fetch(url);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'task.not_found' });
    expect((await patch(url)).status).toBe(404);
  }
  // A missing project (or workspace) is the api's project.not_found, whatever the task key.
  for (const url of [
    `${base}/APP/tasks/WEB-1`,
    'http://api.example.invalid/api/workspaces/task-team-missing/projects/WEB/tasks/WEB-1',
  ]) {
    const response = await fetch(url);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'project.not_found' });
  }
  const missingWorkspace = await fetch(
    'http://api.example.invalid/api/workspaces/task-team-missing/projects/WEB/tasks',
  );
  expect(missingWorkspace.status).toBe(404);
});

it('answers 400 for an invalid task key, patch body and create body', async () => {
  await postWorkspace({ name: 'Task Team Three', slug: 'task-team-three' });
  await postProject('task-team-three', { name: 'Web', key: 'WEB' });
  const base = 'http://api.example.invalid/api/workspaces/task-team-three/projects/WEB/tasks';

  const badKey = await fetch(`${base}/not-a-key`);
  expect(badKey.status).toBe(400);

  const emptyPatch = await fetch(`${base}/WEB-1`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1 }),
  });
  expect(emptyPatch.status).toBe(400);
  expect(await emptyPatch.json()).toMatchObject({ code: 'validation.failed' });

  const noTitle = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ description: 'no title' }),
  });
  expect(noTitle.status).toBe(400);
  expect(await noTitle.json()).toMatchObject({ statusCode: 400, issues: [{ path: 'title' }] });
});

it('keeps tasks usable across a fresh handler set (a new page load)', async () => {
  await postWorkspace({ name: 'Task Team Four', slug: 'task-team-four' });
  await postProject('task-team-four', { name: 'Web', key: 'WEB' });
  const created = await fetch(
    'http://api.example.invalid/api/workspaces/task-team-four/projects/WEB/tasks',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Persisted' }),
    },
  );
  expect(created.status).toBe(201);

  server.resetHandlers(...createApiHandlers());
  try {
    const detail = await fetch(
      'http://api.example.invalid/api/workspaces/task-team-four/projects/WEB/tasks/WEB-1',
    );
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ title: 'Persisted', version: 1 });
    // The numbering survives the reload too: the next task is WEB-2, not WEB-1 again.
    const second = await fetch(
      'http://api.example.invalid/api/workspaces/task-team-four/projects/WEB/tasks',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Next' }),
      },
    );
    expect(await second.json()).toMatchObject({ key: 'WEB-2' });
  } finally {
    server.resetHandlers(...createApiHandlers());
  }
});

it('provides a 5xx override for task update failure paths', async () => {
  server.use(mockTaskUpdateServerError());
  const response = await fetch(
    'http://api.example.invalid/api/workspaces/missing-team/projects/WEB/tasks/WEB-1',
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, title: 'x' }),
    },
  );
  expect(response.status).toBe(500);
  // The api exception filter's exact generic 500 envelope: no `error` field.
  expect(await response.json()).toEqual({
    statusCode: 500,
    code: 'server.internal',
    message: 'Internal server error',
  });
});

it('pins a message once, lists it, unpins it, and drops the pin of a deleted message (UL-248)', async () => {
  await postWorkspace({ name: 'Pins Team', slug: 'pins-team' });
  await postProject('pins-team', { name: 'Web', key: 'WEB' });
  const createdChannel = await fetch(
    'http://api.example.invalid/api/workspaces/pins-team/projects/WEB/channels',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'pins' }),
    },
  );
  const channel = (await createdChannel.json()) as { id: string };
  const send = async (body: string) => {
    const created = await fetch(`http://api.example.invalid/api/channels/${channel.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientMsgId: uuidv7(), body }),
    });
    return (await created.json()) as { id: string };
  };
  const pinsUrl = `http://api.example.invalid/api/channels/${channel.id}/pins`;
  const pinnedIds = async () => {
    const response = await fetch(pinsUrl);
    const { pins } = (await response.json()) as { pins: { messageId: string }[] };
    return pins.map((pin) => pin.messageId);
  };
  const first = await send('first');
  const second = await send('second');

  expect((await fetch(`${pinsUrl}/${first.id}`, { method: 'PUT' })).status).toBe(200);
  expect((await fetch(`${pinsUrl}/${second.id}`, { method: 'PUT' })).status).toBe(200);
  expect((await fetch(`${pinsUrl}/${second.id}`, { method: 'PUT' })).status).toBe(200);
  expect(await pinnedIds()).toEqual([second.id, first.id]);

  expect((await fetch(`${pinsUrl}/${first.id}`, { method: 'DELETE' })).status).toBe(204);
  expect(await pinnedIds()).toEqual([second.id]);

  await fetch(`http://api.example.invalid/api/channels/${channel.id}/messages/${second.id}`, {
    method: 'DELETE',
  });
  expect(await pinnedIds()).toEqual([]);
  expect((await fetch(`${pinsUrl}/${second.id}`, { method: 'PUT' })).status).toBe(404);
});

// Status mocks (UL-280): the project columns and a status change by column id, guarded like the
// api against a column of another project.
it('lists the project columns and moves a task between them', async () => {
  await postWorkspace({ name: 'Status Team', slug: 'status-team' });
  await postProject('status-team', { name: 'Web', key: 'WEB' });
  await postProject('status-team', { name: 'Ops', key: 'OPS' });
  const base = 'http://api.example.invalid/api/workspaces/status-team/projects';
  await fetch(`${base}/WEB/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Status' }),
  });
  const columns = ListBoardColumnsResponseSchema.parse(
    await (await fetch(`${base}/WEB/columns`)).json(),
  );
  expect(columns.map(({ category }) => category)).toEqual([
    'TODO',
    'IN_PROGRESS',
    'REVIEW',
    'DONE',
  ]);
  const foreign = ListBoardColumnsResponseSchema.parse(
    await (await fetch(`${base}/OPS/columns`)).json(),
  );

  const patch = (columnId: string) =>
    fetch(`${base}/WEB/tasks/WEB-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, columnId }),
    });
  const refused = await patch(foreign[3]!.id);
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ code: 'task.column_not_in_project' });

  const moved = TaskResponseSchema.parse(await (await patch(columns[3]!.id)).json());
  expect(moved).toMatchObject({ status: 'DONE', column: columns[3], version: 2 });
});

it('moves a task on the board and keeps it there (UL-296)', async () => {
  server.resetHandlers(...createApiHandlers());
  await postWorkspace({ name: 'Board Team', slug: 'board-moves' });
  await postProject('board-moves', { name: 'Web', key: 'WEB' });
  const url = 'http://api.example.invalid/api/workspaces/board-moves/projects/WEB';
  const post = (path: string, body: unknown) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const board = async () =>
    BoardResponseSchema.parse(await (await fetch(`${url}/board`)).json()).columns;
  const keys = async () => (await board()).map((column) => column.tasks.map(({ key }) => key));
  for (const title of ['One', 'Two', 'Three']) await post('/tasks', { title });
  const [todo, progress] = await board();
  const [one, two, three] = todo?.tasks ?? [];
  const move = { toColumnId: progress?.id, beforeId: null, afterId: null };

  expect((await post('/tasks/WEB-3/move', { ...move, version: three?.version })).status).toBe(200);
  const answer = await post('/tasks/WEB-1/move', {
    ...move,
    beforeId: three?.id,
    version: one?.version,
  });
  expect(MoveTaskResponseSchema.parse(await answer.json()).version).toBe(2);
  // The order of the moves, not of the numbers.
  expect(await keys()).toEqual([['WEB-2'], ['WEB-3', 'WEB-1'], [], []]);

  const stale = await post('/tasks/WEB-1/move', { ...move, version: one?.version });
  expect(stale.status).toBe(409);
  const gone = await post('/tasks/WEB-2/move', {
    ...move,
    beforeId: two?.id,
    version: two?.version,
  });
  expect(gone.status).toBe(400);
  // Both sides empty on a filled column, and a card that is not the last one with nothing below.
  for (const slot of [{}, { beforeId: three?.id }]) {
    const apart = await post('/tasks/WEB-2/move', { ...move, ...slot, version: two?.version });
    expect(await apart.json()).toMatchObject({ code: 'task.move_neighbors_not_adjacent' });
  }
  expect(await keys()).toEqual([['WEB-2'], ['WEB-3', 'WEB-1'], [], []]);
});

it('compares the expected texts of a project like the api (UL-1129)', async () => {
  const workspaces = 'http://api.example.invalid/api/workspaces';
  const send = (url: string, method: string, body: unknown) =>
    fetch(url, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  await send(workspaces, 'POST', { name: 'Texts team', slug: 'texts-team' });
  const projects = `${workspaces}/texts-team/projects`;
  await send(projects, 'POST', { name: 'Old', key: 'WEB', description: 'Text' });
  const patch = (body: unknown) => send(`${projects}/WEB`, 'PATCH', body);

  const saved = await patch({ name: 'Theirs', expected: { name: ['Old'] } });
  expect(await saved.json()).toMatchObject({ name: 'Theirs', description: 'Text' });
  const refused = await patch({ name: 'Mine', expected: { name: ['Old'] } });
  expect(refused.status).toBe(409);
  expect(ProjectVersionConflictResponseSchema.parse(await refused.json()).project).toMatchObject({
    name: 'Theirs',
    description: 'Text',
  });
  // Already there, and a client that expects nothing.
  expect((await patch({ name: 'Theirs', expected: { name: ['Old'] } })).status).toBe(200);
  expect((await patch({ name: 'Mine', description: '' })).status).toBe(200);
});

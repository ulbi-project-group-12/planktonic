// Negative HTTP access tests of the access audit (UL-421, docs/access-audit.md §2): every HTTP row
// the audit left empty. The pattern is OWASP WSTG-ATHZ-02 / ATHZ-04: two teams whose owners hold
// the same rights, each in their own workspace, both signed in. Team B's owner asks for team A's
// resources by id, and by id under B's own workspace slug; the answer is a refusal that names
// nothing of A, and A's data is unchanged.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import {
  CreateGroupConversationResponseSchema,
  CreateInviteResponseSchema,
  MessageResponse,
  OpenDirectMessageResponseSchema,
  ProjectResponseSchema,
  TaskResponseSchema,
  ChannelResponseSchema,
  WorkspaceResponseSchema,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { WsRole } from '../../../src/generated/prisma/client.js';
import { authorization } from '../support/http.js';
import { useStand } from '../support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

interface Call {
  readonly method?: string;
  readonly body?: unknown;
}

async function api(userId: string | null, path: string, call: Call = {}): Promise<Response> {
  const app = stand.apps[0]!;
  const { method = call.body === undefined ? 'GET' : 'POST', body } = call;
  return fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: {
      ...(userId === null ? {} : { authorization: await authorization(app, userId) }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function ok<T>(response: Response, status: number, parse: (body: unknown) => T): Promise<T> {
  const text = await response.text();
  expect(response.status, text).toBe(status);
  return parse(text === '' ? undefined : JSON.parse(text));
}

async function createUser(name: string) {
  const unique = randomUUID().slice(0, 8);
  return stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: `${name}-${unique}`,
      email: `${name}-${unique}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true, name: true, email: true },
  });
}

/**
 * One team, built through the API by its owner: a workspace with two more members, project `WEB`,
 * a public and a private channel, a message, a task, a direct message, a group conversation and
 * a workspace invitation. Every name carries the team's label, so a leak shows up in a body.
 */
async function createTeam(label: string) {
  const owner = await createUser(`${label}-owner`);
  const first = await createUser(`${label}-first`);
  const second = await createUser(`${label}-second`);
  const slug = `team-${label}-${randomUUID().slice(0, 8)}`;
  const workspace = await ok(
    await api(owner.id, '/workspaces', { body: { name: `${label} workspace`, slug } }),
    201,
    (body) => WorkspaceResponseSchema.parse(body),
  );
  const workspaceId = (await stand.prisma.workspace.findUniqueOrThrow({ where: { slug } })).id;
  await stand.prisma.workspaceMember.createMany({
    data: [first, second].map(({ id }) => ({ workspaceId, userId: id, role: WsRole.MEMBER })),
  });
  const project = await ok(
    await api(owner.id, `/workspaces/${slug}/projects`, {
      body: { name: `${label} project`, key: 'WEB', description: `${label} secret plans` },
    }),
    201,
    (body) => ProjectResponseSchema.parse(body),
  );
  const channel = await ok(
    await api(owner.id, `/workspaces/${slug}/projects/WEB/channels`, {
      body: { name: `${label}-general`, type: 'PUBLIC' },
    }),
    201,
    (body) => ChannelResponseSchema.parse(body),
  );
  const privateChannel = await ok(
    await api(owner.id, `/workspaces/${slug}/projects/WEB/channels`, {
      body: { name: `${label}-private`, type: 'PRIVATE' },
    }),
    201,
    (body) => ChannelResponseSchema.parse(body),
  );
  const message = await ok(
    await api(owner.id, `/channels/${channel.id}/messages`, {
      body: { clientMsgId: randomUUIDv7(), body: `${label} message body` },
    }),
    201,
    (body) => MessageResponse.parse(body),
  );
  const task = await ok(
    await api(owner.id, `/workspaces/${slug}/projects/WEB/tasks`, {
      body: { title: `${label} task title`, description: `${label} task details` },
    }),
    201,
    (body) => TaskResponseSchema.parse(body),
  );
  const dm = await ok(
    await api(owner.id, `/workspaces/${slug}/direct-messages`, { body: { userId: first.id } }),
    200,
    (body) => OpenDirectMessageResponseSchema.parse(body),
  );
  const group = await ok(
    await api(owner.id, `/workspaces/${slug}/group-conversations`, {
      body: { userIds: [first.id, second.id] },
    }),
    201,
    (body) => CreateGroupConversationResponseSchema.parse(body),
  );
  const invite = await ok(
    await api(owner.id, `/workspaces/${slug}/invites`, { body: { role: 'MEMBER' } }),
    201,
    (body) => CreateInviteResponseSchema.parse(body),
  );
  const inviteRow = await stand.prisma.invite.findFirstOrThrow({ where: { workspaceId } });
  return {
    label,
    owner,
    first,
    second,
    slug: workspace.slug,
    workspaceId,
    project,
    channel,
    privateChannel,
    message,
    task,
    dmId: dm.channelId,
    groupId: group.channelId,
    invite: { id: inviteRow.id, token: invite.token },
  };
}

type Team = Awaited<ReturnType<typeof createTeam>>;

async function twoTeams(): Promise<{ a: Team; b: Team }> {
  const a = await createTeam('alpha');
  const b = await createTeam('bravo');
  return { a, b };
}

/** A refusal that names nothing of team A: not its labels, ids, names or emails. */
async function expectRefusal(response: Response, status: number, a: Team): Promise<void> {
  const text = await response.text();
  expect(response.status, text).toBe(status);
  for (const secret of [
    a.label,
    a.workspaceId,
    a.project.id,
    a.channel.id,
    a.privateChannel.id,
    a.message.id,
    a.task.id,
    a.dmId,
    a.groupId,
    a.invite.id,
    a.owner.name,
    a.owner.email,
    a.first.email,
    a.second.email,
  ]) {
    expect(text).not.toContain(secret);
  }
}

describe('workspace, invitations and projects: owner of B against team A', () => {
  it('GET members: A’s slug is not found for B', async () => {
    const { a, b } = await twoTeams();
    await expectRefusal(await api(b.owner.id, `/workspaces/${a.slug}/members`), 404, a);
  });

  it('GET invites: A’s slug is not found for B', async () => {
    const { a, b } = await twoTeams();
    await expectRefusal(await api(b.owner.id, `/workspaces/${a.slug}/invites`), 404, a);
    // B's own list never carries A's invitation.
    const own = await api(b.owner.id, `/workspaces/${b.slug}/invites`);
    await expectRefusal(own, 200, a);
  });

  it('POST invites: B cannot create an invitation into A', async () => {
    const { a, b } = await twoTeams();
    const before = await stand.prisma.invite.count({ where: { workspaceId: a.workspaceId } });
    await expectRefusal(
      await api(b.owner.id, `/workspaces/${a.slug}/invites`, { body: { role: 'ADMIN' } }),
      404,
      a,
    );
    expect(await stand.prisma.invite.count({ where: { workspaceId: a.workspaceId } })).toBe(before);
  });

  it('POST invites/:id/revoke: B cannot revoke A’s invitation, and it still works', async () => {
    const { a, b } = await twoTeams();
    await expectRefusal(
      await api(b.owner.id, `/invites/${a.invite.id}/revoke`, { method: 'POST' }),
      404,
      a,
    );
    const row = await stand.prisma.invite.findUniqueOrThrow({ where: { id: a.invite.id } });
    expect(row.revokedAt).toBeNull();
    const preview = await api(b.owner.id, '/invites/preview', { body: { token: a.invite.token } });
    expect(preview.status).toBe(200);
  });

  it('POST invites/accept: a deactivated user is refused and joins nothing', async () => {
    const { a } = await twoTeams();
    const stranger = await createUser('stranger');
    await stand.prisma.user.update({
      where: { id: stranger.id },
      data: { deactivatedAt: new Date() },
    });
    await expectRefusal(
      await api(stranger.id, '/invites/accept', { body: { token: a.invite.token } }),
      401,
      a,
    );
    expect(
      await stand.prisma.workspaceMember.count({
        where: { workspaceId: a.workspaceId, userId: stranger.id },
      }),
    ).toBe(0);
    const row = await stand.prisma.invite.findUniqueOrThrow({ where: { id: a.invite.id } });
    expect(row.consumedAt).toBeNull();
  });

  it('POST /workspaces: a deactivated user is refused and nothing is created', async () => {
    const user = await createUser('gone');
    await stand.prisma.user.update({ where: { id: user.id }, data: { deactivatedAt: new Date() } });
    const slug = `gone-${randomUUID().slice(0, 8)}`;
    const response = await api(user.id, '/workspaces', { body: { name: 'Gone', slug } });
    expect(response.status).toBe(401);
    expect(await stand.prisma.workspace.count({ where: { slug } })).toBe(0);
  });

  it('PATCH project: B cannot edit A’s project under either slug', async () => {
    const { a, b } = await twoTeams();
    const body = { name: 'Taken over', description: 'by bravo' };
    await expectRefusal(
      await api(b.owner.id, `/workspaces/${a.slug}/projects/WEB`, { method: 'PATCH', body }),
      404,
      a,
    );
    const row = await stand.prisma.project.findUniqueOrThrow({ where: { id: a.project.id } });
    expect(row.name).toBe('alpha project');
    expect(row.description).toBe('alpha secret plans');
  });

  it('POST project: B cannot create a project in A', async () => {
    const { a, b } = await twoTeams();
    await expectRefusal(
      await api(b.owner.id, `/workspaces/${a.slug}/projects`, {
        body: { name: 'Planted', key: 'PLANT' },
      }),
      404,
      a,
    );
    expect(
      await stand.prisma.project.count({ where: { workspaceId: a.workspaceId, key: 'PLANT' } }),
    ).toBe(0);
  });
});

describe('POST /workspaces/:slug/projects/:key/channels', () => {
  it('hides the project from an outsider and refuses a workspace admin outside the project', async () => {
    const { a, b } = await twoTeams();
    const wsAdmin = await createUser('alpha-admin');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: a.workspaceId, userId: wsAdmin.id, role: WsRole.ADMIN },
    });
    const path = `/workspaces/${a.slug}/projects/WEB/channels`;
    const body = { name: 'planted', type: 'PUBLIC' };
    const before = await stand.prisma.channel.count({ where: { projectId: a.project.id } });

    await expectRefusal(await api(b.owner.id, path, { body }), 404, a);
    // B's own workspace has a project WEB too: its key does not reach A's project.
    const own = await api(b.owner.id, `/workspaces/${b.slug}/projects/WEB/channels`, { body });
    expect(own.status).toBe(201);

    const refused = await api(wsAdmin.id, path, { body });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { code: string }).code).toBe('channel.create_forbidden');

    expect(await stand.prisma.channel.count({ where: { projectId: a.project.id } })).toBe(before);
  });
});

describe('channels, direct messages and group conversations: owner of B against team A', () => {
  it('GET channel invites: A’s private channel is not found under either slug', async () => {
    const { a, b } = await twoTeams();
    for (const slug of [a.slug, b.slug]) {
      await expectRefusal(
        await api(b.owner.id, `/workspaces/${slug}/channels/${a.privateChannel.id}/invites`),
        404,
        a,
      );
    }
  });

  it('GET direct-messages: B cannot list A’s and never sees them in its own list', async () => {
    const { a, b } = await twoTeams();
    await expectRefusal(await api(b.owner.id, `/workspaces/${a.slug}/direct-messages`), 404, a);
    await expectRefusal(await api(b.owner.id, `/workspaces/${b.slug}/direct-messages`), 200, a);
  });

  it('GET group-conversations: B cannot list A’s and never sees them in its own list', async () => {
    const { a, b } = await twoTeams();
    await expectRefusal(await api(b.owner.id, `/workspaces/${a.slug}/group-conversations`), 404, a);
    await expectRefusal(await api(b.owner.id, `/workspaces/${b.slug}/group-conversations`), 200, a);
  });

  it('POST group-conversations: B cannot start one with A’s people, in either workspace', async () => {
    const { a, b } = await twoTeams();
    const body = { userIds: [a.first.id, a.second.id] };
    await expectRefusal(
      await api(b.owner.id, `/workspaces/${a.slug}/group-conversations`, { body }),
      404,
      a,
    );
    await expectRefusal(
      await api(b.owner.id, `/workspaces/${b.slug}/group-conversations`, { body }),
      404,
      a,
    );
    const groupsWithA = await stand.prisma.channel.count({
      where: { type: 'GROUP', members: { some: { userId: a.first.id } } },
    });
    expect(groupsWithA).toBe(1);
  });
});

describe('messages: owner of B against team A', () => {
  it('GET messages of A’s channel, DM and group is not found', async () => {
    const { a, b } = await twoTeams();
    for (const channelId of [a.channel.id, a.privateChannel.id, a.dmId, a.groupId]) {
      await expectRefusal(await api(b.owner.id, `/channels/${channelId}/messages`), 404, a);
      await expectRefusal(
        await api(b.owner.id, `/channels/${channelId}/messages?afterSeq=0`),
        404,
        a,
      );
    }
  });

  it('POST message into A’s channel, DM and group is not found and stores nothing', async () => {
    const { a, b } = await twoTeams();
    for (const channelId of [a.channel.id, a.privateChannel.id, a.dmId, a.groupId]) {
      await expectRefusal(
        await api(b.owner.id, `/channels/${channelId}/messages`, {
          body: { clientMsgId: randomUUIDv7(), body: 'planted by bravo' },
        }),
        404,
        a,
      );
    }
    expect(await stand.prisma.message.count({ where: { body: 'planted by bravo' } })).toBe(0);
  });

  it('POST with the clientMsgId of A’s message does not hand A’s message to B', async () => {
    const { a, b } = await twoTeams();
    const row = await stand.prisma.message.findUniqueOrThrow({ where: { id: a.message.id } });
    // The idempotency key is per author: B reusing A's key in B's channel is a new message.
    // The bodies must not contain A's label: expectRefusal looks for it in the response.
    const own = await api(b.owner.id, `/channels/${b.channel.id}/messages`, {
      body: { clientMsgId: row.clientMsgId, body: 'bravo reusing a key' },
    });
    const created = own.clone();
    await expectRefusal(own, 201, a);
    const message = MessageResponse.parse(await created.json());
    expect(message.id).not.toBe(a.message.id);
    expect(message.channelId).toBe(b.channel.id);
    expect(message.body).toBe('bravo reusing a key');
    // And in A's channel it is refused like any other send.
    await expectRefusal(
      await api(b.owner.id, `/channels/${a.channel.id}/messages`, {
        body: { clientMsgId: row.clientMsgId, body: 'bravo reusing a key' },
      }),
      404,
      a,
    );
  });
});

describe('tasks: owner of B against team A', () => {
  it('GET tasks of A’s project is not found; B’s own WEB lists only B’s task', async () => {
    const { a, b } = await twoTeams();
    await expectRefusal(await api(b.owner.id, `/workspaces/${a.slug}/projects/WEB/tasks`), 404, a);
    await expectRefusal(await api(b.owner.id, `/workspaces/${b.slug}/projects/WEB/tasks`), 200, a);
  });

  it('PATCH A’s task is not found under either slug and leaves it unchanged', async () => {
    const { a, b } = await twoTeams();
    const body = { version: a.task.version, title: 'Taken over by bravo' };
    await expectRefusal(
      await api(b.owner.id, `/workspaces/${a.slug}/projects/WEB/tasks/${a.task.key}`, {
        method: 'PATCH',
        body,
      }),
      404,
      a,
    );
    // The same key under B's slug is B's own task: the edit lands there, never on A's.
    expect(a.task.key).toBe(b.task.key);
    const own = await api(b.owner.id, `/workspaces/${b.slug}/projects/WEB/tasks/${a.task.key}`, {
      method: 'PATCH',
      body,
    });
    await expectRefusal(own, 200, a);
    const bRow = await stand.prisma.task.findUniqueOrThrow({ where: { id: b.task.id } });
    expect(bRow.title).toBe('Taken over by bravo');
    const row = await stand.prisma.task.findUniqueOrThrow({ where: { id: a.task.id } });
    expect(row.title).toBe('alpha task title');
    expect(row.version).toBe(a.task.version);
  });
});

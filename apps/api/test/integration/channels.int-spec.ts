// Open channels over the API (UL-178, UL-180): create, read, update, archive and permissions.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import {
  ChannelDetailsResponseSchema,
  ChannelNameConflictResponseSchema,
  ChannelResponseSchema,
  ListChannelsResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import { ChannelRole, Prisma, ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { ChannelsRepository } from '../../src/modules/channels/channels.repository.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { RealtimeService } from '../../src/modules/realtime/realtime.service.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function createUser(name: string) {
  return stand.prisma.user.create({
    data: { name, email: `${name}@users.invalid`, passwordHash: '!' },
    select: { id: true },
  });
}

/**
 * One workspace "team" whose owner is the seeded author; one project WEB whose members are the
 * author and `member`. `wsMember` and `wsAdmin` belong to the workspace but not to the project,
 * `outsider` to nothing.
 */
async function setupProject() {
  const member = await createUser('member');
  const wsMember = await createUser('ws-member');
  const wsAdmin = await createUser('ws-admin');
  const outsider = await createUser('outsider');
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: 'Team',
      slug: 'team',
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER },
          { userId: member.id, role: WsRole.MEMBER },
          { userId: wsMember.id, role: WsRole.MEMBER },
          { userId: wsAdmin.id, role: WsRole.ADMIN },
        ],
      },
    },
    select: { id: true, slug: true },
  });
  const project = await stand.prisma.project.create({
    data: {
      workspaceId: workspace.id,
      key: 'WEB',
      name: 'Website',
      members: {
        create: [
          { userId: DEFAULT_AUTHOR_ID, role: ProjectRole.MEMBER },
          { userId: member.id, role: ProjectRole.MEMBER },
        ],
      },
    },
    select: { id: true, key: true },
  });
  return { workspace, project, member, wsMember, wsAdmin, outsider };
}

/** Any channel request: `path` starts at `/workspaces/...`. */
async function api(
  userId: string | null,
  path: string,
  init: { method?: 'GET' | 'POST' | 'PATCH'; body?: unknown } = {},
): Promise<Response> {
  const app = stand.apps[0]!;
  const method = init.method ?? ('body' in init ? 'POST' : 'GET');
  return fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: {
      ...(userId ? { authorization: await authorization(app, userId) } : {}),
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

const LIST = '/workspaces/team/projects/WEB/channels';
const byId = (channelId: string, slug = 'team') => `/workspaces/${slug}/channels/${channelId}`;

async function createChannel(userId: string, body: unknown = { name: 'General' }) {
  const response = await api(userId, LIST, { body });
  expect(response.status).toBe(201);
  return ChannelResponseSchema.parse(await response.json());
}

describe('POST /api/workspaces/:slug/projects/:key/channels', () => {
  it('creates a public channel and makes its creator the channel admin', async () => {
    const { member } = await setupProject();
    const response = await api(member.id, LIST, {
      body: { name: '  General  ', description: '  Team talk  ' },
    });

    expect(response.status).toBe(201);
    const channel = ChannelResponseSchema.parse(await response.json());
    expect(channel).toMatchObject({ name: 'General', description: 'Team talk', type: 'PUBLIC' });
    expect(
      await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } }),
    ).toMatchObject({ createdById: member.id });
    expect(await stand.prisma.channelMember.findMany({ where: { channelId: channel.id } })).toEqual(
      [{ channelId: channel.id, userId: member.id, role: ChannelRole.ADMIN }],
    );
  });

  it('returns 401 without an access token', async () => {
    await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID);
    const responses = await Promise.all([
      api(null, LIST),
      api(null, LIST, { body: { name: 'Other' } }),
      api(null, byId(channel.id)),
      api(null, `/channels/${channel.id}/messages`),
    ]);
    expect(responses.map(({ status }) => status)).toEqual([401, 401, 401, 401]);
  });

  it('answers 409 when the project already has a channel with that name', async () => {
    const { member } = await setupProject();
    await createChannel(member.id, { name: 'General' });

    const conflict = await api(member.id, LIST, { body: { name: '  general ' } });
    expect(conflict.status).toBe(409);
    expect(ChannelNameConflictResponseSchema.parse(await conflict.json()).issues[0]?.path).toBe(
      'name',
    );
    expect(await stand.prisma.channel.count()).toBe(1);
  });

  it('answers 400 for invalid fields', async () => {
    await setupProject();
    const invalid = [
      { name: '   ' },
      { name: 'x'.repeat(81) },
      { name: 'ok', description: 'x'.repeat(1001) },
      { name: 'has\u0000nul' },
      { description: 'no name' },
    ];
    for (const body of invalid) {
      const response = await api(DEFAULT_AUTHOR_ID, LIST, { body });
      expect(response.status).toBe(400);
      expect(ValidationErrorResponse.safeParse(await response.json()).success).toBe(true);
    }
    expect(await stand.prisma.channel.count()).toBe(0);
  });
});

describe('PATCH /api/workspaces/:slug/channels/:channelId', () => {
  it('lets a channel admin rename and describe the channel', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id, { name: 'General' });

    const response = await api(member.id, byId(channel.id), {
      method: 'PATCH',
      body: { name: '  Updated  ', description: '  New description  ' },
    });
    expect(response.status).toBe(200);
    const updated = ChannelResponseSchema.parse(await response.json());
    expect(updated).toMatchObject({ name: 'Updated', description: 'New description' });

    const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(stored).toMatchObject({ name: 'Updated', description: 'New description' });
  });

  it('lets workspace owner, project admin and channel admin manage a public channel', async () => {
    const { member, wsAdmin } = await setupProject();
    const projectAdminUser = await createUser('project-admin');
    const workspace = await stand.prisma.workspace.findUniqueOrThrow({ where: { slug: 'team' } });
    const project = await stand.prisma.project.findUniqueOrThrow({
      where: { workspaceId_key: { workspaceId: workspace.id, key: 'WEB' } },
    });
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: projectAdminUser.id, role: WsRole.MEMBER },
    });
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: projectAdminUser.id, role: ProjectRole.ADMIN },
    });
    const channel = await createChannel(member.id, { name: 'General' });

    expect(
      (
        await api(DEFAULT_AUTHOR_ID, byId(channel.id), {
          method: 'PATCH',
          body: { name: 'ByOwner' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(projectAdminUser.id, byId(channel.id), {
          method: 'PATCH',
          body: { name: 'ByProjectAdmin' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(member.id, byId(channel.id), {
          method: 'PATCH',
          body: { name: 'ByChannelAdmin' },
        })
      ).status,
    ).toBe(200);
    // A workspace admin without project membership cannot see the public channel at all.
    expect(
      (await api(wsAdmin.id, byId(channel.id), { method: 'PATCH', body: { name: 'ByWsAdmin' } }))
        .status,
    ).toBe(404);
  });

  it('answers 403 to a plain project member without admin roles', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID, { name: 'General' });

    const response = await api(member.id, byId(channel.id), {
      method: 'PATCH',
      body: { name: 'Hijacked' },
    });
    expect(response.status).toBe(403);
    const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(stored.name).toBe('General');
  });

  it('answers 404 to an outsider, a workspace-only member, or the wrong slug', async () => {
    const { member, wsMember, outsider } = await setupProject();
    const channel = await createChannel(member.id);

    expect(
      (await api(outsider.id, byId(channel.id), { method: 'PATCH', body: { name: 'X' } })).status,
    ).toBe(404);
    expect(
      (await api(wsMember.id, byId(channel.id), { method: 'PATCH', body: { name: 'X' } })).status,
    ).toBe(404);
    expect(
      (
        await api(member.id, byId(channel.id, 'other-team'), {
          method: 'PATCH',
          body: { name: 'X' },
        })
      ).status,
    ).toBe(404);
  });

  it('answers 400 for invalid or empty patches', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id);

    const invalid = [
      {},
      { archived: false },
      { name: '   ' },
      { name: 'x'.repeat(81) },
      { description: 'x'.repeat(1001) },
      { extra: true },
    ];
    for (const body of invalid) {
      const response = await api(member.id, byId(channel.id), { method: 'PATCH', body });
      expect(response.status).toBe(400);
      expect(ValidationErrorResponse.safeParse(await response.json()).success).toBe(true);
    }
  });

  it('answers 409 when the name collides case-insensitively, including with an archived channel', async () => {
    const { member } = await setupProject();
    const first = await createChannel(member.id, { name: 'General' });
    await createChannel(member.id, { name: 'Other' });

    const conflict = await api(member.id, byId(first.id), {
      method: 'PATCH',
      body: { name: '  other ' },
    });
    expect(conflict.status).toBe(409);
    expect(ChannelNameConflictResponseSchema.parse(await conflict.json()).issues[0]?.path).toBe(
      'name',
    );

    await stand.prisma.channel.update({
      where: { id: (await createChannel(member.id, { name: 'Archived' })).id },
      data: { archivedAt: new Date() },
    });
    const archivedConflict = await api(member.id, byId(first.id), {
      method: 'PATCH',
      body: { name: 'Archived' },
    });
    expect(archivedConflict.status).toBe(409);
  });

  it('archives the channel and freezes further management', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id, { name: 'General' });

    const archived = await api(member.id, byId(channel.id), {
      method: 'PATCH',
      body: { archived: true },
    });
    expect(archived.status).toBe(200);
    const archivedBody = ChannelResponseSchema.parse(await archived.json());
    expect(archivedBody.archivedAt).not.toBeNull();

    const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
    expect(stored.archivedAt).not.toBeNull();

    const listed = await api(member.id, LIST);
    expect(listed.status).toBe(200);
    expect(ListChannelsResponseSchema.parse(await listed.json())).toEqual([
      expect.objectContaining({ id: channel.id, archivedAt: archivedBody.archivedAt }),
    ]);

    const detail = ChannelDetailsResponseSchema.parse(
      await (await api(member.id, byId(channel.id))).json(),
    );
    expect(detail.canManageChannel).toBe(false);

    const rePatch = await api(member.id, byId(channel.id), {
      method: 'PATCH',
      body: { name: 'Renamed' },
    });
    expect(rePatch.status).toBe(403);
    expect((await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } })).name).toBe(
      'General',
    );
  });

  it('rejects a patch when the role is lost between the check and the write', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id, { name: 'General' });
    const storedChannel = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: channel.id },
    });
    const projectId = storedChannel.projectId;
    if (!projectId) throw new Error('Public channel must belong to a project');

    const app = stand.apps[0]!;
    const repository = app.get(ChannelsRepository);
    const originalUpdate = repository.updateChannel.bind(repository);
    let roleRemoved = false;
    const spy = vi.spyOn(repository, 'updateChannel').mockImplementation(async (...args) => {
      if (!roleRemoved) {
        roleRemoved = true;
        // The service has already passed assertCanRead and can(channel.manage); now, before the
        // repository re-reads the membership under its transaction lock, remove it. This models
        // the race the row-lock re-check is meant to catch.
        await stand.prisma.projectMember.deleteMany({
          where: { projectId, userId: member.id },
        });
      }
      return originalUpdate(...args);
    });

    try {
      const response = await api(member.id, byId(channel.id), {
        method: 'PATCH',
        body: { name: 'Renamed' },
      });
      expect(response.status).toBe(403);
      expect(roleRemoved).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('turns a concurrent name collision into a 409 instead of a 500', async () => {
    const { member } = await setupProject();
    const projectAdminUser = await createUser('project-admin-race');
    const workspace = await stand.prisma.workspace.findUniqueOrThrow({ where: { slug: 'team' } });
    const project = await stand.prisma.project.findUniqueOrThrow({
      where: { workspaceId_key: { workspaceId: workspace.id, key: 'WEB' } },
    });
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: projectAdminUser.id, role: WsRole.MEMBER },
    });
    await stand.prisma.projectMember.create({
      data: { projectId: project.id, userId: projectAdminUser.id, role: ProjectRole.ADMIN },
    });

    const first = await createChannel(member.id, { name: 'First' });
    const second = await createChannel(member.id, { name: 'Second' });

    const app = stand.apps[0]!;
    const prismaService = app.get(PrismaService);
    const originalQueryRaw = prismaService.$queryRaw.bind(prismaService);
    let preCheckCount = 0;
    let releaseBarrier = () => {};
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const queryRawSpy = vi
      .spyOn(prismaService, '$queryRaw')
      .mockImplementation((...args: Parameters<typeof prismaService.$queryRaw>) => {
        const [query] = args;
        const sql = Array.isArray(query)
          ? query.join('')
          : (query as { toString(): string }).toString();
        if (sql.includes('SELECT id FROM channels') && sql.includes('lower(name) = lower')) {
          preCheckCount += 1;
          if (preCheckCount === 2) releaseBarrier();
          return barrier.then(() => originalQueryRaw(...args)) as Prisma.PrismaPromise<unknown>;
        }
        return originalQueryRaw(...args);
      });

    try {
      // Both requests run the name pre-check, see it is free, and only then race to write.
      const [one, two] = await Promise.all([
        api(member.id, byId(first.id), { method: 'PATCH', body: { name: 'Collision' } }),
        api(projectAdminUser.id, byId(second.id), { method: 'PATCH', body: { name: 'Collision' } }),
      ]);

      expect([one.status, two.status].sort()).toEqual([200, 409]);
      const loser = one.status === 409 ? one : two;
      expect(ChannelNameConflictResponseSchema.parse(await loser.json()).issues[0]?.path).toBe(
        'name',
      );

      const rows = await stand.prisma.channel.findMany({
        where: { id: { in: [first.id, second.id] } },
      });
      const collisionRows = rows.filter((r) => r.name === 'Collision');
      expect(collisionRows).toHaveLength(1);
      const loserRow = rows.find((r) => r.id !== collisionRows[0]?.id);
      expect(loserRow?.name).not.toBe('Collision');
    } finally {
      queryRawSpy.mockRestore();
    }
  });

  it('rejects a patch when workspace membership is lost between the check and the write', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id, { name: 'General' });
    const workspace = await stand.prisma.workspace.findUniqueOrThrow({ where: { slug: 'team' } });

    const app = stand.apps[0]!;
    const repository = app.get(ChannelsRepository);
    const originalUpdate = repository.updateChannel.bind(repository);
    let membershipRemoved = false;
    const spy = vi.spyOn(repository, 'updateChannel').mockImplementation(async (...args) => {
      if (!membershipRemoved) {
        membershipRemoved = true;
        // The service has already passed assertCanRead and can(channel.manage); now, before the
        // repository re-reads the membership under its transaction lock, remove workspace membership.
        // Project membership and channel admin rights remain, but workspace membership is mandatory.
        await stand.prisma.workspaceMember.deleteMany({
          where: { workspaceId: workspace.id, userId: member.id },
        });
      }
      return originalUpdate(...args);
    });

    try {
      const response = await api(member.id, byId(channel.id), {
        method: 'PATCH',
        body: { name: 'Renamed' },
      });
      expect(response.status).toBe(403);
      expect(membershipRemoved).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('channel visibility', () => {
  it('shows the channel to every project member, in the list and by id', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id, {
      name: 'General',
      description: 'Team talk',
    });

    const listed = await api(DEFAULT_AUTHOR_ID, LIST);
    expect(listed.status).toBe(200);
    expect(ListChannelsResponseSchema.parse(await listed.json())).toEqual([channel]);

    const opened = await api(member.id, byId(channel.id));
    expect(opened.status).toBe(200);
    expect(ChannelResponseSchema.parse(await opened.json())).toEqual(channel);
  });

  it('hides the channel from a workspace member who is not in the project', async () => {
    const { wsMember } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID);

    expect((await api(wsMember.id, LIST)).status).toBe(404);
    expect((await api(wsMember.id, byId(channel.id))).status).toBe(404);
    expect((await api(wsMember.id, LIST, { body: { name: 'Other' } })).status).toBe(404);
  });

  it('hides the channel from an outsider, even one left in channel_members', async () => {
    const { outsider } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID);
    await stand.prisma.channelMember.create({
      data: { channelId: channel.id, userId: outsider.id, role: ChannelRole.MEMBER },
    });

    expect((await api(outsider.id, LIST)).status).toBe(404);
    expect((await api(outsider.id, byId(channel.id))).status).toBe(404);
    expect((await api(outsider.id, LIST, { body: { name: 'Other' } })).status).toBe(404);
  });

  it('shows a workspace admin an empty project list but not the channel itself', async () => {
    const { wsAdmin } = await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID);

    const listed = await api(wsAdmin.id, LIST);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([]);
    expect((await api(wsAdmin.id, byId(channel.id))).status).toBe(404);
    // The project is visible to an admin, but creating channels is a project member's right.
    expect((await api(wsAdmin.id, LIST, { body: { name: 'Other' } })).status).toBe(403);
  });

  it('keeps channels inside their workspace and project', async () => {
    await setupProject();
    const channel = await createChannel(DEFAULT_AUTHOR_ID);
    await stand.prisma.workspace.create({
      data: {
        name: 'Other team',
        slug: 'other-team',
        members: { create: { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER } },
      },
    });

    // The author may read the channel, so only the slug check can answer 404 here.
    expect((await api(DEFAULT_AUTHOR_ID, byId(channel.id))).status).toBe(200);
    expect((await api(DEFAULT_AUTHOR_ID, byId(channel.id, 'other-team'))).status).toBe(404);
    expect((await api(DEFAULT_AUTHOR_ID, byId(randomUUID()))).status).toBe(404);
    expect(
      (await api(DEFAULT_AUTHOR_ID, '/workspaces/team/projects/MISSING/channels')).status,
    ).toBe(404);
  });
});

describe('/api/channels/:id/messages', () => {
  it('denies reads and writes to anyone who cannot read the channel', async () => {
    const { member, wsMember, outsider } = await setupProject();
    const channel = await createChannel(member.id);
    const app = stand.apps[0]!;
    const url = `${await app.getUrl()}/api/channels/${channel.id}/messages`;
    const as = async (userId: string, method: 'GET' | 'POST') =>
      fetch(url, {
        method,
        headers: {
          authorization: await authorization(app, userId),
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        ...(method === 'POST'
          ? { body: JSON.stringify({ clientMsgId: randomUUIDv7(), body: 'hi' }) }
          : {}),
      });

    expect((await as(member.id, 'GET')).status).toBe(200);
    expect((await as(member.id, 'POST')).status).toBe(201);
    expect((await as(wsMember.id, 'GET')).status).toBe(404);
    expect((await as(wsMember.id, 'POST')).status).toBe(404);
    expect((await as(outsider.id, 'GET')).status).toBe(404);
    expect((await as(outsider.id, 'POST')).status).toBe(404);
  });

  it('forbids posts to an archived channel while keeping history readable', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id);
    const app = stand.apps[0]!;
    const url = `${await app.getUrl()}/api/channels/${channel.id}/messages`;
    const post = async (body: string) =>
      fetch(url, {
        method: 'POST',
        headers: {
          authorization: await authorization(app, member.id),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ clientMsgId: randomUUIDv7(), body }),
      });

    const first = await post('before archive');
    expect(first.status).toBe(201);

    const archived = await api(member.id, byId(channel.id), {
      method: 'PATCH',
      body: { archived: true },
    });
    expect(archived.status).toBe(200);
    expect(ChannelResponseSchema.parse(await archived.json()).archivedAt).not.toBeNull();

    const blocked = await post('after archive');
    expect(blocked.status).toBe(403);

    const history = await fetch(url, {
      headers: { authorization: await authorization(app, member.id) },
    });
    expect(history.status).toBe(200);
    const body = (await history.json()) as { messages: { body: string }[] };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.body).toBe('before archive');

    const stored = await stand.prisma.message.findMany({ where: { channelId: channel.id } });
    expect(stored).toHaveLength(1);
  });

  it('prevents a message when the channel is archived while the send transaction is in flight', async () => {
    const { member } = await setupProject();
    const channel = await createChannel(member.id, { name: 'General' });
    const app = stand.apps[0]!;
    const prismaService = app.get(PrismaService);
    const publish = vi.spyOn(app.get(RealtimeService), 'publish');

    const originalTransaction = prismaService.$transaction.bind(prismaService) as (
      fn: unknown,
      options?: unknown,
    ) => Promise<unknown>;
    let entered = false;
    let releaseGate = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const transactionSpy = vi
      .spyOn(prismaService, '$transaction')
      .mockImplementation(async (fn: unknown, options: unknown) => {
        if (!entered) {
          entered = true;
          await gate;
        }
        return originalTransaction(fn, options);
      });

    const postUrl = `${await app.getUrl()}/api/channels/${channel.id}/messages`;
    let postSettled = false;
    const postPromise = fetch(postUrl, {
      method: 'POST',
      headers: {
        authorization: await authorization(app, member.id),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ clientMsgId: randomUUIDv7(), body: 'racing' }),
    }).finally(() => {
      postSettled = true;
    });

    try {
      const start = Date.now();
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      while (!entered && !postSettled && Date.now() - start < 5000) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }

      const archived = await api(member.id, byId(channel.id), {
        method: 'PATCH',
        body: { archived: true },
      });
      expect(archived.status).toBe(200);

      releaseGate();
      const postResponse = await postPromise;
      expect(postResponse.status).toBe(403);

      const stored = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channel.id } });
      expect(stored.lastSeq).toBe(0n);
      expect(await stand.prisma.message.count({ where: { channelId: channel.id } })).toBe(0);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      releaseGate();
      await postPromise.catch(() => {});
      publish.mockRestore();
      transactionSpy.mockRestore();
    }
  });
});

// AccessService on real Postgres: the membership query itself, not a mocked repository.
import { describe, expect, it } from 'vitest';
import { AccessService } from '../../src/core/access/access.service.js';
import { ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function createUser(name: string) {
  return stand.prisma.user.create({
    data: { emailVerifiedAt: new Date(), name, email: `${name}@users.invalid`, passwordHash: '!' },
    select: { id: true },
  });
}

async function createWorkspace(slug: string, members: Readonly<Record<string, WsRole>>) {
  return stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: Object.entries(members).map(([userId, role]) => ({ userId, role })) },
    },
    select: { id: true, slug: true },
  });
}

function deactivate(userId: string) {
  return stand.prisma.user.update({ where: { id: userId }, data: { deactivatedAt: new Date() } });
}

describe('AccessService on the database', () => {
  it('reads the role from the membership of that workspace only', async () => {
    const access = stand.apps[0]!.get(AccessService);
    const [owner, admin, member, outsider] = await Promise.all(
      ['owner', 'admin', 'member', 'outsider'].map(createUser),
    );
    const workspace = await createWorkspace('team', {
      [owner!.id]: WsRole.OWNER,
      [admin!.id]: WsRole.ADMIN,
      [member!.id]: WsRole.MEMBER,
    });
    // Owning another workspace gives nothing in this one.
    const other = await createWorkspace('other-team', { [outsider!.id]: WsRole.OWNER });

    await expect(access.getWorkspaceRole(owner!, workspace.id)).resolves.toBe(WsRole.OWNER);
    await expect(access.getWorkspaceRole(admin!, workspace.id)).resolves.toBe(WsRole.ADMIN);
    await expect(access.getWorkspaceRole(member!, workspace.id)).resolves.toBe(WsRole.MEMBER);
    await expect(access.getWorkspaceRole(outsider!, workspace.id)).resolves.toBeNull();
    await expect(access.getWorkspaceRole(owner!, other.id)).resolves.toBeNull();

    const scope = { workspaceId: workspace.id };
    await expect(access.can(member!, 'workspace.read', scope)).resolves.toBe(true);
    await expect(access.can(member!, 'workspace.update', scope)).resolves.toBe(false);
    await expect(access.can(admin!, 'workspace.update', scope)).resolves.toBe(true);
    await expect(access.can(outsider!, 'workspace.read', scope)).resolves.toBe(false);
    await expect(access.can(outsider!, 'workspace.update', scope)).resolves.toBe(false);
  });

  it('denies every check to a deactivated user who still has a membership row', async () => {
    const access = stand.apps[0]!.get(AccessService);
    const [owner, member] = await Promise.all(['owner', 'member'].map(createUser));
    const workspace = await createWorkspace('team', {
      [owner!.id]: WsRole.OWNER,
      [member!.id]: WsRole.MEMBER,
    });
    const scope = { workspaceId: workspace.id };
    const transfer = { ...scope, targetUserId: member!.id };
    await expect(access.can(owner!, 'workspace.ownership.transfer', transfer)).resolves.toBe(true);

    await deactivate(member!.id);

    await expect(access.getWorkspaceRole(member!, workspace.id)).resolves.toBeNull();
    await expect(access.can(member!, 'workspace.read', scope)).resolves.toBe(false);
    await expect(access.can(member!, 'workspace.create')).resolves.toBe(false);
    // A deactivated member is not a valid target either.
    await expect(access.can(owner!, 'workspace.ownership.transfer', transfer)).resolves.toBe(false);

    await deactivate(owner!.id);
    await expect(access.can(owner!, 'workspace.read', scope)).resolves.toBe(false);
  });
});

describe('AccessService channel checks on the database', () => {
  async function createProjectChannel(workspaceId: string, members: Record<string, ProjectRole>) {
    const project = await stand.prisma.project.create({
      data: {
        workspaceId,
        key: 'WEB',
        name: 'Website',
        members: { create: Object.entries(members).map(([userId, role]) => ({ userId, role })) },
      },
      select: { id: true },
    });
    const channel = await stand.prisma.channel.create({
      data: {
        workspaceId,
        projectId: project.id,
        type: 'PUBLIC',
        name: 'general',
        createdById: Object.keys(members)[0]!,
      },
      select: { id: true },
    });
    return { project, channel };
  }

  it('reads a public channel for project members only, list and by id', async () => {
    const access = stand.apps[0]!.get(AccessService);
    const [member, wsAdmin, outsider] = await Promise.all(
      ['member', 'ws-admin', 'outsider'].map(createUser),
    );
    const workspace = await createWorkspace('team', {
      [member!.id]: WsRole.MEMBER,
      [wsAdmin!.id]: WsRole.ADMIN,
    });
    const { project, channel } = await createProjectChannel(workspace.id, {
      [member!.id]: 'MEMBER',
    });

    await expect(access.can(member!, 'channel.read', { channelId: channel.id })).resolves.toBe(
      true,
    );
    await expect(access.assertCanRead(member!, channel.id)).resolves.toMatchObject({
      id: channel.id,
    });
    // A workspace admin reads the project card but not its channels (ADR-0002 §4).
    await expect(access.can(wsAdmin!, 'channel.read', { channelId: channel.id })).resolves.toBe(
      false,
    );
    await expect(access.can(outsider!, 'channel.read', { channelId: channel.id })).resolves.toBe(
      false,
    );

    await expect(access.listReadableChannelIds(member!, workspace.id)).resolves.toEqual([
      channel.id,
    ]);
    await expect(access.listReadableChannelIds(member!, workspace.id, project.id)).resolves.toEqual(
      [channel.id],
    );
    await expect(access.listReadableChannelIds(wsAdmin!, workspace.id)).resolves.toEqual([]);
    await expect(access.listReadableChannelIds(outsider!, workspace.id)).resolves.toEqual([]);

    await expect(
      access.can(member!, 'channel.create', { workspaceId: workspace.id, projectId: project.id }),
    ).resolves.toBe(true);
    await expect(
      access.can(wsAdmin!, 'channel.create', { workspaceId: workspace.id, projectId: project.id }),
    ).resolves.toBe(false);
  });

  it('drops a deactivated project member from every channel check', async () => {
    const access = stand.apps[0]!.get(AccessService);
    const member = await createUser('member');
    const workspace = await createWorkspace('team', { [member.id]: WsRole.MEMBER });
    const { project, channel } = await createProjectChannel(workspace.id, {
      [member.id]: 'MEMBER',
    });

    await deactivate(member.id);

    await expect(access.can(member, 'channel.read', { channelId: channel.id })).resolves.toBe(
      false,
    );
    await expect(
      access.can(member, 'channel.create', { workspaceId: workspace.id, projectId: project.id }),
    ).resolves.toBe(false);
    await expect(access.listReadableChannelIds(member, workspace.id)).resolves.toEqual([]);
    await expect(
      access.can(member, 'project.read', { workspaceId: workspace.id, projectId: project.id }),
    ).resolves.toBe(false);
  });

  it('sends a task of one project with a source channel of another only to readers of both', async () => {
    const access = stand.apps[0]!.get(AccessService);
    const [both, onlyTasks] = await Promise.all(['both', 'only-tasks'].map(createUser));
    const workspace = await createWorkspace('team', {
      [both!.id]: WsRole.MEMBER,
      [onlyTasks!.id]: WsRole.MEMBER,
    });
    const tasks = await stand.prisma.project.create({
      data: {
        workspaceId: workspace.id,
        key: 'API',
        name: 'Api',
        members: {
          create: [
            { userId: both!.id, role: 'MEMBER' },
            { userId: onlyTasks!.id, role: 'MEMBER' },
          ],
        },
      },
      select: { id: true },
    });
    // The source channel is a public one of another project, which only `both` belongs to.
    const { channel } = await createProjectChannel(workspace.id, { [both!.id]: 'MEMBER' });
    const sessions = await Promise.all(
      [both!, onlyTasks!].map(({ id }) =>
        stand.prisma.session.create({
          data: {
            userId: id,
            refreshTokenHash: `hash-${id}`,
            expiresAt: new Date(Date.now() + 60 * 60 * 1000),
          },
          select: { id: true },
        }),
      ),
    );

    await expect(access.listProjectTaskReaderSessionIds(tasks.id, channel.id)).resolves.toEqual([
      sessions[0]!.id,
    ]);
    await expect(access.listProjectTaskReaderSessionIds(tasks.id)).resolves.toEqual(
      expect.arrayContaining(sessions.map(({ id }) => id)),
    );
  });
});

describe('GET /api/workspaces/:slug', () => {
  it('opens the workspace for every role and hides it from a removed member', async () => {
    const app = stand.apps[0]!;
    const [owner, admin, member] = await Promise.all(['owner', 'admin', 'member'].map(createUser));
    const workspace = await createWorkspace('team', {
      [owner!.id]: WsRole.OWNER,
      [admin!.id]: WsRole.ADMIN,
      [member!.id]: WsRole.MEMBER,
    });
    const url = `${await app.getUrl()}/api/workspaces/${workspace.slug}`;
    const open = async (userId: string) =>
      fetch(url, { headers: { authorization: await authorization(app, userId) } });

    for (const user of [owner!, admin!, member!]) {
      expect((await open(user.id)).status).toBe(200);
    }

    await stand.prisma.workspaceMember.delete({
      where: { workspaceId_userId: { workspaceId: workspace.id, userId: member!.id } },
    });
    const removed = await open(member!.id);
    expect(removed.status).toBe(404);
    expect(await removed.json()).toMatchObject({ statusCode: 404, message: 'Workspace not found' });
  });
});

// A member whose account is blocked is removed like any other one (UL-1097): from the workspace, a
// project and a PRIVATE channel, by the same people, with the same rows, events and revocations.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import {
  ChannelRole,
  PlatformRole,
  type Prisma,
  ProjectRole,
  WsRole,
} from '../../src/generated/prisma/client.js';
import { authorization, openAdminMode } from './support/http.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'] });
const app = () => stand.apps[0]!;

beforeEach(() => app().get(SettingsService).reload());
afterEach(() => {
  vi.restoreAllMocks();
});

async function call(method: string, path: string, header: string, body?: unknown) {
  const response = await fetch(`${await app().getUrl()}/api${path}`, {
    method,
    headers: {
      authorization: header,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const { code } = (text ? JSON.parse(text) : {}) as { code?: string };
  return { status: response.status, code };
}

async function createUser(name: string, extra: Record<string, unknown> = {}): Promise<string> {
  const { id } = await stand.prisma.user.create({
    data: {
      name,
      email: `${name}-${randomUUID()}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
      ...extra,
    },
    select: { id: true },
  });
  return id;
}

const setBlocked = (
  id: string,
  blocked: boolean,
  client: Prisma.TransactionClient = stand.prisma,
) => client.user.update({ where: { id }, data: { deactivatedAt: blocked ? new Date() : null } });

/**
 * `target` is in the project, its PUBLIC channel, the PRIVATE one they alone administrate and
 * another where `lead` does, has a task, an invitation and a voice state in every channel.
 */
async function setup() {
  const [owner, admin, peer, lead, target] = [
    await createUser('owner'),
    await createUser('admin'),
    await createUser('peer'),
    await createUser('lead'),
    await createUser('target'),
  ];
  const slug = `ws-${randomUUID().slice(0, 8)}`;
  const people = [
    { userId: peer, role: ProjectRole.MEMBER },
    { userId: lead, role: ProjectRole.ADMIN },
    { userId: target, role: ProjectRole.MEMBER },
  ];
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [
          { userId: owner, role: WsRole.OWNER },
          { userId: admin, role: WsRole.ADMIN },
          ...[peer, lead, target].map((userId) => ({ userId, role: WsRole.MEMBER })),
        ],
      },
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          taskSeq: 1,
          members: { create: people },
          boardColumns: { create: [...BASE_BOARD_COLUMNS] },
        },
      },
    },
    select: { id: true, projects: { select: { id: true, boardColumns: true } } },
  });
  const project = workspace.projects[0]!;
  const channel = async (
    name: string,
    type: 'PUBLIC' | 'PRIVATE',
    members: [string, ChannelRole][],
  ) => {
    const { id } = await stand.prisma.channel.create({
      data: {
        name,
        type,
        workspaceId: workspace.id,
        projectId: project.id,
        createdById: target,
        members: { create: members.map(([userId, role]) => ({ userId, role })) },
      },
      select: { id: true },
    });
    await stand.prisma.voiceAccessState.create({ data: { channelId: id, userId: target } });
    return id;
  };
  const open = await channel('open', 'PUBLIC', [[target, 'MEMBER']]);
  const own = await channel('own', 'PRIVATE', [
    [target, 'ADMIN'],
    [peer, 'MEMBER'],
  ]);
  const shared = await channel('shared', 'PRIVATE', [
    [lead, 'ADMIN'],
    [target, 'MEMBER'],
  ]);
  const { id: taskId } = await stand.prisma.task.create({
    data: {
      projectId: project.id,
      number: 1,
      title: 'Task',
      description: '',
      authorId: owner,
      columnId: project.boardColumns.find(({ category }) => category === 'TODO')!.id,
      position: 'a0',
      assigneeId: target,
    },
    select: { id: true },
  });
  await stand.prisma.invite.create({
    data: {
      workspaceId: workspace.id,
      createdById: target,
      role: WsRole.MEMBER,
      tokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  const ids = { owner, admin, peer, lead, target };
  return {
    ...ids,
    slug,
    workspaceId: workspace.id,
    projectId: project.id,
    open,
    own,
    shared,
    taskId,
  };
}
type World = Awaited<ReturnType<typeof setup>>;

const paths = ({ slug, shared }: World) => ({
  workspace: `/workspaces/${slug}/members`,
  project: `/workspaces/${slug}/projects/WEB/members`,
  channel: `/workspaces/${slug}/channels/${shared}/members`,
});

/** What is left of the target, and what a removal did for the others. */
async function state({ workspaceId, projectId, own, target, taskId }: World) {
  const where = { userId: target };
  const [successor] = await stand.prisma.channelMember.findMany({
    where: { channelId: own, role: 'ADMIN' },
  });
  return {
    workspace: await stand.prisma.workspaceMember.count({ where: { ...where, workspaceId } }),
    project: await stand.prisma.projectMember.count({ where: { ...where, projectId } }),
    channels: (await stand.prisma.channelMember.findMany({ where }))
      .map((row) => row.channelId)
      .sort(),
    ownAdmin: successor?.userId,
    openInvites: await stand.prisma.invite.count({
      where: { createdById: target, revokedAt: null },
    }),
    assignee: (await stand.prisma.task.findUniqueOrThrow({ where: { id: taskId } })).assigneeId,
    history: await stand.prisma.taskEvent.count({ where: { taskId, kind: 'ASSIGNEE' } }),
    revoked: (
      await stand.prisma.voiceRevocation.findMany({ where: { ...where, completedAt: null } })
    )
      .map((row) => row.channelId)
      .sort(),
    queued: await stand.prisma.outbox.count({ where: { type: 'voice.access_revoke_requested' } }),
  };
}

describe.each([
  ['an active', false],
  ['a blocked', true],
] as const)('%s member', (_name, blocked) => {
  /** Removes the target and returns the events of the removal, by person. */
  async function remove(world: World, from: keyof ReturnType<typeof paths>, actor: string) {
    if (blocked) await setBlocked(world.target, true);
    const header = await authorization(app(), actor);
    const publish = vi.spyOn(app().get(RealtimePublisher), 'publish');
    const answer = await call('DELETE', `${paths(world)[from]}/${world.target}`, header);
    expect(answer.status, answer.code).toBe(204);
    return publish.mock.calls.map(([room, event, payload]) => {
      const { channelIds, channelId, projectKey } = payload as {
        channelIds?: string[];
        channelId?: string;
        projectKey?: string;
      };
      return [room, event, channelIds ? [...channelIds].sort() : (channelId ?? projectKey)];
    });
  }

  it.each(['owner', 'admin'] as const)('is removed from the workspace by the %s', async (by) => {
    const world = await setup();
    const { target, peer, open, own, shared } = world;
    const all = [open, own, shared].sort();

    const events = await remove(world, 'workspace', world[by]);

    expect(await state(world)).toEqual({
      workspace: 0,
      project: 0,
      channels: [open],
      ownAdmin: peer,
      openInvites: 0,
      assignee: null,
      history: 1,
      revoked: all,
      queued: 3,
    });
    expect(events).toEqual([
      [`user:${target}`, 'channel:removed', all],
      [`user:${peer}`, 'channel:changed', own],
      [`user:${target}`, 'project:removed', 'WEB'],
    ]);
  });

  it.each(['owner', 'lead'] as const)('is removed from a project by the %s', async (by) => {
    const world = await setup();
    const { target, peer, open, own, shared } = world;
    const all = [open, own, shared].sort();

    const events = await remove(world, 'project', world[by]);

    expect(await state(world)).toEqual({
      workspace: 1,
      project: 0,
      channels: [],
      ownAdmin: peer,
      openInvites: 1,
      assignee: null,
      history: 1,
      revoked: all,
      queued: 3,
    });
    expect(events).toEqual([
      [`user:${target}`, 'channel:removed', all],
      [`user:${peer}`, 'channel:changed', own],
      [`user:${target}`, 'project:removed', 'WEB'],
    ]);
  });

  it('is removed from a PRIVATE channel by its admin', async () => {
    const world = await setup();
    const { target, lead, open, own, shared } = world;

    const events = await remove(world, 'channel', lead);

    expect(await state(world)).toMatchObject({
      workspace: 1,
      project: 1,
      channels: [open, own].sort(),
      ownAdmin: target,
      assignee: target,
      revoked: [shared],
      queued: 1,
    });
    expect(events).toEqual([[`user:${target}`, 'channel:removed', [shared]]]);
  });

  it('is not removed by somebody without the right', async () => {
    const world = await setup();
    const { slug, workspaceId, owner, admin, peer, target } = world;
    const outsider = await createUser('outsider');
    if (blocked) await setBlocked(target, true);
    const before = await state(world);
    const as = async (actor: string, path: string, user = target) =>
      (await call('DELETE', `${path}/${user}`, await authorization(app(), actor))).status;
    const { workspace, project, channel } = paths(world);

    // The lists hide a blocked member, so nobody without the right may tell them from one who left.
    const refused = blocked ? 404 : 403;
    expect(await as(peer, workspace)).toBe(refused);
    expect(await as(peer, workspace, outsider)).toBe(404);
    // Here the right is asked before the target: the same answer about anybody.
    for (const user of [target, outsider]) {
      expect(await as(peer, project, user)).toBe(403);
      expect(await as(peer, channel, user)).toBe(404);
    }
    for (const path of [workspace, project, channel]) expect(await as(outsider, path)).toBe(404);
    // A workspace admin is not in the PRIVATE channel, and removes neither an admin nor the owner.
    expect(await as(admin, channel)).toBe(404);
    await stand.prisma.workspaceMember.update({
      where: { workspaceId_userId: { workspaceId, userId: target } },
      data: { role: WsRole.ADMIN },
    });
    expect(await as(admin, workspace)).toBe(refused);
    await setBlocked(owner, blocked);
    expect(await as(admin, workspace, owner)).toBe(refused);

    expect(await state(world)).toEqual(before);
    expect(await stand.prisma.workspaceMember.count({ where: { workspace: { slug } } })).toBe(5);
  });
});

it('a blocked member is still refused wherever somebody gains something', async () => {
  const world = await setup();
  const { slug, workspaceId, owner, lead, target, open, own, shared } = world;
  await setBlocked(target, true);
  const later = await createUser('later', { deactivatedAt: new Date() });
  await stand.prisma.workspaceMember.create({
    data: { workspaceId, userId: later, role: WsRole.MEMBER },
  });
  const as = { owner: await authorization(app(), owner), lead: await authorization(app(), lead) };
  const { workspace, project } = paths(world);
  const at = `/workspaces/${slug}/channels`;
  const before = await state(world);

  const answers = [
    await call('POST', project, as.lead, { userId: later }),
    await call('PATCH', `${workspace}/${target}/role`, as.owner, { role: 'ADMIN' }),
    await call('PATCH', `${project}/${target}/role`, as.owner, { role: 'ADMIN' }),
    await call('PATCH', `${at}/${open}/members/${target}`, as.lead, { role: 'ADMIN' }),
    await call('PATCH', `${at}/${shared}/members/${target}`, as.lead, { role: 'ADMIN' }),
    await call('POST', `${at}/${shared}/invites`, as.lead, { recipientId: later }),
    await call('POST', `${workspace}/${target}/ownership`, as.owner),
  ];

  expect(answers.map(({ status }) => status)).toEqual(answers.map(() => 404));
  expect(await state(world)).toEqual({ ...before, ownAdmin: target });
  expect(own).not.toBe(shared);
});

describe('a removal that meets a ban or an unban', () => {
  async function support() {
    const id = await createUser('support', {
      totpEnabledAt: new Date(),
      platformRole: PlatformRole.PLATFORM_ADMIN,
    });
    const header = await authorization(app(), id);
    await openAdminMode(stand.prisma, header);
    return header;
  }

  it.each([
    ['ban', true],
    ['unban', false],
  ] as const)(
    'does not depend on a %s that is not committed yet',
    { timeout: caseTimeout(1) },
    async (_action, blocked) => {
      const world = await setup();
      await setBlocked(world.target, !blocked);
      const header = await authorization(app(), world.admin);

      await stand.prisma.$transaction(
        async (tx) => {
          await setBlocked(world.target, blocked, tx);
          const path = `${paths(world).workspace}/${world.target}`;
          expect((await call('DELETE', path, header)).status).toBe(204);
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      expect(await state(world)).toMatchObject({ workspace: 0, project: 0, assignee: null });
    },
  );

  it.each(['ban', 'unban'] as const)(
    'and a %s in the middle of it both finish, once each',
    { timeout: caseTimeout(1) },
    async (action) => {
      const world = await setup();
      const { target, admin, taskId, open, own, shared } = world;
      await setBlocked(target, action === 'unban');
      const [header, platform] = [await authorization(app(), admin), await support()];
      let removal: ReturnType<typeof call> | undefined;
      try {
        await stand.prisma.$transaction(
          async (tx) => {
            const [holder] = await tx.$queryRaw<{ pid: number }[]>`
              SELECT pg_backend_pid() AS pid FROM tasks WHERE id = ${taskId}::uuid FOR UPDATE`;
            // The removal stops at the task, with the memberships locked and deleted.
            removal = call('DELETE', `${paths(world).workspace}/${target}`, header);
            await waitFor(async () => {
              expect(await waitingOn(stand.prisma, holder!.pid)).not.toBeNull();
            });
            const path = `/admin/users/${target}/${action}`;
            const answer = await call('POST', path, platform, { reason: 'Spam in channels' });
            expect(answer.status, answer.code).toBe(200);
          },
          { timeout: LOCK_HOLD_TIMEOUT_MS },
        );
        expect((await removal!).status).toBe(204);
      } finally {
        await removal?.catch(() => undefined);
      }

      const { workspace, revoked, history } = await state(world);
      expect({ workspace, history }).toEqual({ workspace: 0, history: 1 });
      // An unban starts a new voice generation, so a channel may have a revocation for each.
      expect([...new Set(revoked)]).toEqual([open, own, shared].sort());
      const { deactivatedAt } = await stand.prisma.user.findUniqueOrThrow({
        where: { id: target },
      });
      expect(deactivatedAt === null).toBe(action === 'unban');
    },
  );
});

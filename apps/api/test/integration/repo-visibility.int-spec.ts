// Who sees a project's connected repository, on real Postgres (UL-315, ADR-0011): `canSeeRepo` and
// `listRepoViewerIds` against one table, a right that ends at once, and answers that do not tell a
// hidden repository from none. The locks of the setting are in project-repos.int-spec.ts.
import { randomUUID } from 'node:crypto';
import { GithubConnectionResponseSchema } from '@app/contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { AccessService } from '../../src/core/access/access.service.js';
import type { ChannelType, RepoVisibility } from '../../src/generated/prisma/client.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });

type Fixture = Awaited<ReturnType<typeof fixture>>;

const people = [
  'owner', // owns the workspace, outside the project
  'manager', // workspace admin, outside the project
  'insider', // workspace admin, in the project, not in the private channel
  'admin', // project admin, not in the private channel
  'reader', // project member, in the private channel
  'member', // project member, not in it
  'outsider', // workspace member, outside the project
  'removed', // no longer in the project; the channel row was left behind
  'gone', // no longer in the workspace; project and channel rows were left behind
  'deactivated', // everywhere, but the account is off
] as const;

type Person = (typeof people)[number];

const inProject: Person[] = ['insider', 'admin', 'reader', 'member'];

beforeEach(async () => {
  await stand.prisma.githubInstallation.create({
    data: { id: 11, accountId: 1011, accountLogin: 'acme', accountType: 'Organization' },
  });
});

async function fixture() {
  const { prisma } = stand;
  const entries = await Promise.all(
    people.map(async (name) => {
      const { id } = await prisma.user.create({
        data: {
          name,
          email: `${name}-${randomUUID()}@example.test`,
          passwordHash: '!',
          emailVerifiedAt: new Date(),
          deactivatedAt: name === 'deactivated' ? new Date() : null,
        },
      });
      return [name, id] as const;
    }),
  );
  const ids = Object.fromEntries(entries) as Record<Person, string>;
  const wsRoles = { owner: 'OWNER', manager: 'ADMIN', insider: 'ADMIN' } as const;
  const slug = `it-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const workspace = await prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: people
          .filter((name) => name !== 'gone')
          .map((name) => ({
            userId: ids[name],
            role: name in wsRoles ? wsRoles[name as keyof typeof wsRoles] : 'MEMBER',
          })),
      },
    },
  });
  const project = (key: string) =>
    prisma.project.create({
      data: {
        workspaceId: workspace.id,
        key,
        name: key,
        members: {
          create: [...inProject, 'gone' as const, 'deactivated' as const].map((name) => ({
            userId: ids[name],
            role: name === 'admin' ? ('ADMIN' as const) : ('MEMBER' as const),
          })),
        },
      },
    });
  // API never gets a repository: what WEB must look like to those who may not see its own.
  const [web, api] = [await project('WEB'), await project('API')];
  const channel = async (
    type: ChannelType,
    projectId: string,
    archivedAt: Date | null = null,
    readers: Person[] = ['reader', 'removed', 'gone', 'deactivated'],
    workspaceId = workspace.id,
  ) => {
    const members = type === 'PUBLIC' ? [] : readers;
    const { id } = await prisma.channel.create({
      data: {
        workspaceId,
        projectId,
        type,
        name: `c-${randomUUID().slice(0, 8)}`,
        createdById: ids.owner,
        archivedAt,
        members: { create: members.map((name) => ({ userId: ids[name], role: 'MEMBER' })) },
      },
    });
    return id;
  };
  const connect = async (visibility: RepoVisibility, notifyChannelId: string | null) => {
    const data = { visibility, notifyChannelId };
    const { id } = await prisma.projectRepo.upsert({
      where: { projectId: web.id },
      update: data,
      create: {
        ...data,
        projectId: web.id,
        installationId: 11,
        repoId: 7,
        fullName: 'acme/secret',
        isPrivate: true,
      },
    });
    return id;
  };
  return { slug, ids, web, api, channel, connect };
}

async function request(
  { slug, ids }: Fixture,
  who: Person,
  method: string,
  path: string,
  body?: object,
  replica = 0,
) {
  const app = stand.apps[replica]!;
  const response = await fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects${path}`, {
    method,
    headers: {
      authorization: await authorization(app, ids[who]),
      'content-type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.text() };
}

const statusFor = async (at: Fixture, who: Person, replica = 0) => {
  const { body } = await request(at, who, 'GET', '/WEB/github', undefined, replica);
  return GithubConnectionResponseSchema.parse(JSON.parse(body)).status;
};

describe('who sees the repository of a project (UL-315)', () => {
  it('one table for the question and for the list', async () => {
    const at = await fixture();
    const access = stand.apps[0]!.get(AccessService);
    const closed = await at.channel('PRIVATE', at.web.id);
    const open = await at.channel('PUBLIC', at.web.id);
    const now = new Date();
    // The api stores neither this nor a channel of another project; the rule does not rely on that.
    const slug = `it-${randomUUID().slice(0, 8)}`;
    const elsewhere = await stand.prisma.workspace.create({ data: { name: slug, slug } });
    const foreign = await at.channel('PUBLIC', at.web.id, null, [], elsewhere.id);
    const table: [string, RepoVisibility, string | null, Person[]][] = [
      ['project, private channel', 'PROJECT', closed, inProject],
      ['project, no channel', 'PROJECT', null, inProject],
      ['channel, private', 'CHANNEL', closed, ['reader']],
      ['channel, public', 'CHANNEL', open, inProject],
      ['channel, gone', 'CHANNEL', null, []],
      [
        'channel, private and archived',
        'CHANNEL',
        await at.channel('PRIVATE', at.web.id, now),
        ['reader'],
      ],
      [
        'channel, public and archived',
        'CHANNEL',
        await at.channel('PUBLIC', at.web.id, now),
        inProject,
      ],
      ['channel of another project', 'CHANNEL', await at.channel('PUBLIC', at.api.id), []],
      ['channel of another workspace', 'CHANNEL', foreign, []],
    ];
    for (const [name, visibility, channelId, expected] of table) {
      const connection = await at.connect(visibility, channelId);
      const answers = await Promise.all(
        people.map(async (who) =>
          (await access.canSeeRepo({ id: at.ids[who] }, connection)) ? [who] : [],
        ),
      );
      expect(answers.flat(), `canSeeRepo: ${name}`).toEqual(expected);
      const listed = await access.listRepoViewerIds(connection);
      expect(listed.sort(), `listRepoViewerIds: ${name}`).toEqual(
        expected.map((who) => at.ids[who]).sort(),
      );
    }
    await expect(access.canSeeRepo({ id: at.ids.reader }, randomUUID())).resolves.toBe(false);
    await expect(access.listRepoViewerIds(randomUUID())).resolves.toEqual([]);
  });

  it('ends for a removed person with the next request, on both replicas', async () => {
    const at = await fixture();
    const { prisma } = stand;
    const userId = at.ids.reader;
    const channelId = await at.channel('PRIVATE', at.web.id);
    const connection = await at.connect('CHANNEL', channelId);
    const both = () => Promise.all([0, 1].map((replica) => statusFor(at, 'reader', replica)));
    await expect(both()).resolves.toEqual(['connected', 'connected']);
    await prisma.channelMember.delete({ where: { channelId_userId: { channelId, userId } } });
    await expect(both()).resolves.toEqual(['disconnected', 'disconnected']);

    await at.connect('PROJECT', channelId);
    await expect(both()).resolves.toEqual(['connected', 'connected']);
    await prisma.projectMember.delete({
      where: { projectId_userId: { projectId: at.web.id, userId } },
    });
    for (const [replica, app] of stand.apps.entries()) {
      const answer = await request(at, 'reader', 'GET', '/WEB/github', undefined, replica);
      expect(answer.status).toBe(404);
      const access = app.get(AccessService);
      await expect(access.canSeeRepo({ id: userId }, connection)).resolves.toBe(false);
    }
  });

  it('follows a replaced channel, and closes when the channel is deleted', async () => {
    const at = await fixture();
    // The project has private channels only, and its admin reads the second one.
    const first = await at.channel('PRIVATE', at.web.id);
    const second = await at.channel('PRIVATE', at.web.id, null, ['member', 'admin']);
    await at.connect('CHANNEL', first);
    const seen = () =>
      Promise.all((['reader', 'member', 'insider'] as const).map((who) => statusFor(at, who)));
    const change = (body: object) => request(at, 'admin', 'PATCH', '/WEB/github', body);
    // `insider` is a workspace admin: they see the connection because they manage it.
    await expect(seen()).resolves.toEqual(['connected', 'disconnected', 'connected']);
    expect((await change({ notifyChannelId: second })).status).toBe(204);
    await expect(seen()).resolves.toEqual(['disconnected', 'connected', 'connected']);

    await stand.prisma.channel.delete({ where: { id: second } });
    await expect(seen()).resolves.toEqual(['disconnected', 'disconnected', 'connected']);
    const { body } = await request(at, 'admin', 'GET', '/WEB/github');
    expect(JSON.parse(body)).toMatchObject({
      status: 'connected',
      canManage: true,
      visibility: 'CHANNEL',
      notifyChannel: null,
    });
    const next = await at.channel('PRIVATE', at.web.id, null, ['reader', 'admin']);
    expect((await change({ notifyChannelId: next })).status).toBe(204);
    await expect(seen()).resolves.toEqual(['connected', 'disconnected', 'connected']);
    expect((await change({ visibility: 'PROJECT', repoId: '7' })).status).toBe(204);
    await expect(seen()).resolves.toEqual(['connected', 'connected', 'connected']);
  });

  it('a project admin narrows it, and it closes for the others at once', async () => {
    const at = await fixture();
    await at.connect('PROJECT', await at.channel('PRIVATE', at.web.id));
    await expect(statusFor(at, 'member')).resolves.toBe('connected');
    const narrow = (who: Person) =>
      request(at, who, 'PATCH', '/WEB/github', { visibility: 'CHANNEL', repoId: '7' });
    expect((await narrow('member')).status).toBe(403);
    expect((await narrow('outsider')).status).toBe(404);
    await expect(statusFor(at, 'member')).resolves.toBe('connected');
    // This admin is not in the channel: they go on managing what they no longer see the data of.
    expect((await narrow('admin')).status).toBe(204);
    await expect(statusFor(at, 'member', 1)).resolves.toBe('disconnected');
    await expect(statusFor(at, 'reader', 1)).resolves.toBe('connected');
    const { body } = await request(at, 'admin', 'GET', '/WEB/github');
    expect(JSON.parse(body)).toMatchObject({
      status: 'connected',
      visibility: 'CHANNEL',
      notifyChannel: null,
    });
  });

  it('no answer tells a member that a hidden repository is connected', async () => {
    const at = await fixture();
    const channelId = await at.channel('PRIVATE', at.web.id);
    await at.connect('CHANNEL', channelId);
    const requests: [string, string, object?][] = [
      ['GET', ''],
      ['POST', '/connect', {}],
      ['POST', '/connect/complete', { ticket: 't'.repeat(43) }],
      ['PUT', '/repository', { repoId: '7', notifyChannelId: channelId }],
      ['PATCH', '', { visibility: 'PROJECT', repoId: '7' }],
      ['PATCH', '', { notifyChannelId: channelId }],
      ['DELETE', '/repository'],
    ];
    for (const [method, path, body] of requests) {
      const hidden = await request(at, 'member', method, `/WEB/github${path}`, body);
      const none = await request(at, 'member', method, `/API/github${path}`, body);
      expect(hidden, `${method} ${path}`).toEqual(none);
      expect(hidden.body).not.toContain('secret');
    }
    await expect(stand.prisma.projectRepo.count()).resolves.toBe(1);
  });

  it('connecting changes nothing for the workspace outside the project', async () => {
    const at = await fixture();
    const view = () =>
      Promise.all(['', '/WEB', '/WEB/github'].map((path) => request(at, 'outsider', 'GET', path)));
    const before = await view();
    expect(before.map(({ status }) => status)).toEqual([200, 404, 404]);
    await at.connect('PROJECT', await at.channel('PUBLIC', at.web.id));
    await expect(view()).resolves.toEqual(before);
  });
});

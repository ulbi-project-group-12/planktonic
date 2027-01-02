// Who sees a project's connected repository, on real Postgres (UL-315, ADR-0011): `canSeeRepo` and
// `listRepoViewerIds` against one table, a right that ends at once, and answers that do not tell a
// hidden repository from none. The locks of the setting are in project-repos.int-spec.ts. At the end
// every place that shows a pull request, asked by everybody (UL-952).
import { randomUUID } from 'node:crypto';
import { GithubConnectionResponseSchema } from '@app/contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { AccessService } from '../../src/core/access/access.service.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import type { ChannelType, RepoVisibility } from '../../src/generated/prisma/client.js';
import { useGithubDeliveries } from './support/github-deliveries.js';
import { authorization } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });
const github = useGithubDeliveries(stand);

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
  const connect = async (
    visibility: RepoVisibility,
    notifyChannelId: string | null,
    repoId = 7,
  ) => {
    const data = { visibility, notifyChannelId };
    const { id } = await prisma.projectRepo.upsert({
      where: { projectId: web.id },
      update: data,
      create: {
        ...data,
        projectId: web.id,
        installationId: 11,
        repoId,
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

describe('every place that shows a pull request (UL-952)', () => {
  /** What each place answers: the status, and "shown" when the body names the pull request or its repository. */
  type Seen = Record<keyof ReturnType<typeof placesOf>, string>;

  interface Announced {
    channelId: string;
    messageId: string;
    pullRequestId: string;
  }

  const placesOf = ({ slug }: Fixture, { channelId, messageId }: Announced) => {
    const project = `/workspaces/${slug}/projects/WEB`;
    return {
      connection: `${project}/github`,
      card: `${project}/tasks/WEB-1/pull-requests`,
      history: `${project}/tasks/WEB-1/events`,
      source: `${project}/tasks/WEB-2`,
      linked: `${project}/tasks/WEB-2/linked-messages`,
      feed: `/channels/${channelId}/messages`,
      thread: `/channels/${channelId}/messages/${messageId}/replies`,
      pins: `/channels/${channelId}/pins`,
      savedHere: `/channels/${channelId}/saved-messages`,
      saved: `/workspaces/${slug}/saved-messages`,
      search: `/workspaces/${slug}/search/messages?q=Zanzibar`,
      notifications: '/notifications',
    };
  };

  const everywhere = (answer: string): Seen => ({
    ...{ connection: answer, card: answer, history: answer, source: answer, linked: answer },
    ...{ feed: answer, thread: answer, pins: answer, savedHere: answer },
    ...{ saved: answer, search: answer, notifications: answer },
  });
  /** The saved messages of one channel are ids only. */
  const SHOWN: Seen = { ...everywhere('200 shown'), savedHere: '200' };
  /** In the project, not in the notification channel. */
  const NOT_IN_CHANNEL: Seen = {
    ...everywhere('200'),
    ...{ feed: '404', thread: '404', pins: '404', savedHere: '404' },
  };
  /** Who manages the connection is told which repository it is (ADR-0011 §5), and nothing of it. */
  const MANAGES = { connection: '200 shown' };
  /** In the workspace, not in the project. */
  const NOT_IN_PROJECT: Seen = {
    ...everywhere('404'),
    ...{ saved: '200', search: '200', notifications: '200' },
  };
  const MANAGES_FROM_OUTSIDE: Seen = {
    ...{ ...NOT_IN_PROJECT, ...MANAGES },
    ...{ card: '403', history: '403', source: '403', linked: '403' },
  };
  const NOT_IN_WORKSPACE: Seen = { ...NOT_IN_PROJECT, saved: '404', search: '404' };

  const CLOSED: Record<Person, Seen> = {
    owner: MANAGES_FROM_OUTSIDE,
    manager: MANAGES_FROM_OUTSIDE,
    insider: { ...NOT_IN_CHANNEL, ...MANAGES },
    admin: { ...NOT_IN_CHANNEL, ...MANAGES },
    reader: SHOWN,
    member: NOT_IN_CHANNEL,
    outsider: NOT_IN_PROJECT,
    removed: NOT_IN_PROJECT,
    gone: NOT_IN_WORKSPACE,
    deactivated: everywhere('401'),
  };

  /**
   * Pull request 2 moved WEB-1 and is announced in `channelId`. WEB-2 was made from that message and
   * is linked to it, the message is pinned, and everybody saved it and was asked for a review: what
   * hides these rows from a person is the check of the read, not their absence.
   */
  async function announce(at: Fixture, channelId: string, word = 'Zanzibar'): Promise<Announced> {
    const { prisma } = stand;
    const projectId = at.web.id;
    const everybody = Object.values(at.ids);
    await prisma.boardColumn.createMany({
      data: BASE_BOARD_COLUMNS.map((column) => ({ ...column, projectId })),
    });
    const { id: columnId } = await prisma.boardColumn.findFirstOrThrow({
      where: { projectId, category: 'TODO' },
    });
    const task = (number: number, sourceMessageId?: string) =>
      prisma.task.create({
        data: {
          ...{ projectId, number, columnId, sourceMessageId, title: 'A task' },
          ...{ position: `a${String(number)}`, authorId: at.ids.admin },
        },
      });
    await task(1);
    const { repoId } = await prisma.projectRepo.update({
      where: { projectId },
      data: { createdAt: new Date('2025-01-01T00:00:00Z') },
    });
    github.startAt(Date.now() - 10_000);
    const url = 'https://github.com/acme/secret/pull/2';
    const pr = { title: `WEB-1 ${word}`, html_url: url };
    const change = { repoId: Number(repoId), installationId: 11, fullName: 'acme/secret', pr };
    expect(await github.deliver('opened', change)).toBe('DONE');

    const { id: messageId } = await prisma.message.findFirstOrThrow({
      where: { channelId, kind: 'GITHUB' },
    });
    const { id: pullRequestId } = await prisma.pullRequest.findFirstOrThrow({
      where: { projectRepo: { projectId } },
    });
    const { id: taskId } = await task(2, messageId);
    await prisma.taskMessageLink.create({
      data: { taskId, messageId, linkedById: at.ids.admin },
    });
    await prisma.pin.create({ data: { channelId, messageId, pinnedById: at.ids.admin } });
    await prisma.savedMessage.createMany({
      data: everybody.map((userId) => ({ userId, messageId })),
    });
    await prisma.notification.createMany({
      data: everybody.map((userId) => ({
        ...{ userId, workspaceId: at.web.workspaceId, type: 'review_requested', payload: {} },
        ...{ entityType: 'PULL_REQUEST', entityId: pullRequestId },
        dedupeKey: `review:${pullRequestId}:a1`,
      })),
    });
    return { channelId, messageId, pullRequestId };
  }

  async function call(path: string, header: string, method = 'GET', body?: object) {
    const response = await fetch(`${await stand.apps[0]!.getUrl()}/api${path}`, {
      method,
      headers: { authorization: header, 'content-type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: response.status, text: await response.text() };
  }

  /** Every place of `there` with the session `header`. */
  async function look(there: ReturnType<typeof placesOf>, header: string) {
    const entries = await Promise.all(
      Object.entries(there).map(async ([place, path]) => {
        const { status, text } = await call(path, header);
        const shown = /Zanzibar|acme\/secret/.test(text) ? ' shown' : '';
        return [place, `${String(status)}${shown}`] as const;
      }),
    );
    return Object.fromEntries(entries) as Seen;
  }

  /** A session of each, from when the account was still open: a blocked one gets no new one. */
  async function sessions(at: Fixture): Promise<Record<Person, string>> {
    const where = { id: at.ids.deactivated };
    await stand.prisma.user.update({ where, data: { deactivatedAt: null } });
    const entries = await Promise.all(
      people.map(async (who) => [who, await authorization(stand.apps[0]!, at.ids[who])] as const),
    );
    await stand.prisma.user.update({ where, data: { deactivatedAt: new Date() } });
    return Object.fromEntries(entries) as Record<Person, string>;
  }

  it('shows it to the readers of the private channel, and ends with the channel, the project, the workspace or the account', async () => {
    const at = await fixture();
    const { prisma } = stand;
    const { ids, web } = at;
    // An admin of the other project, with no right in this one.
    await prisma.projectMember.create({
      data: { projectId: at.api.id, userId: ids.outsider, role: 'ADMIN' },
    });
    const channelId = await at.channel('PRIVATE', web.id);
    await at.connect('CHANNEL', channelId);
    const announced = await announce(at, channelId);
    const there = placesOf(at, announced);

    // These three had every right that the reader has; the fixture has taken one from each.
    const project = { projectId: web.id, userId: ids.removed };
    const workspace = { workspaceId: web.workspaceId, userId: ids.gone };
    const account = { id: ids.deactivated };
    await prisma.projectMember.create({ data: { ...project, role: 'MEMBER' } });
    await prisma.workspaceMember.create({ data: { ...workspace, role: 'MEMBER' } });
    const headers = await sessions(at);
    await prisma.user.update({ where: account, data: { deactivatedAt: null } });
    for (const who of ['reader', 'removed', 'gone', 'deactivated'] as const) {
      expect([who, await look(there, headers[who])]).toEqual([who, SHOWN]);
    }
    await prisma.projectMember.delete({ where: { projectId_userId: project } });
    await prisma.workspaceMember.delete({ where: { workspaceId_userId: workspace } });
    await prisma.user.update({ where: account, data: { deactivatedAt: new Date() } });

    for (const who of people) {
      expect([who, await look(there, headers[who])]).toEqual([who, CLOSED[who]]);
    }

    const member = { channelId, userId: ids.reader };
    await prisma.channelMember.delete({ where: { channelId_userId: member } });
    expect(await look(there, headers.reader)).toEqual(NOT_IN_CHANNEL);
  });

  it('opened to the project: shows it to its members without the channel, and to nobody else', async () => {
    const at = await fixture();
    const channelId = await at.channel('PRIVATE', at.web.id);
    await at.connect('PROJECT', channelId);
    const there = placesOf(at, await announce(at, channelId));
    const opened = { connection: '200 shown', card: '200 shown', history: '200 shown' };
    const headers = await sessions(at);
    for (const who of people) {
      const seen =
        inProject.includes(who) && who !== 'reader'
          ? { ...NOT_IN_CHANNEL, ...opened, notifications: '200 shown' }
          : CLOSED[who];
      expect([who, await look(there, headers[who])]).toEqual([who, seen]);
    }
  });

  it('lets only who sees it link it to a task or take the link back', async () => {
    const at = await fixture();
    const channelId = await at.channel('PRIVATE', at.web.id);
    await at.connect('CHANNEL', channelId);
    const { pullRequestId } = await announce(at, channelId);
    const headers = await sessions(at);
    const path = `/workspaces/${at.slug}/projects/WEB/tasks/WEB-2/pull-requests`;
    const url = 'https://github.com/acme/secret/pull/2';
    const links = () => stand.prisma.taskPullRequest.count({ where: { manual: true } });
    const refusals: [Person, number][] = [
      ...(['owner', 'manager'] as const).map((who) => [who, 403] as [Person, number]),
      ...(['insider', 'admin', 'member'] as const).map((who) => [who, 409] as [Person, number]),
      ...(['outsider', 'removed', 'gone'] as const).map((who) => [who, 404] as [Person, number]),
      ['deactivated', 401],
    ];
    const refused = async (method: string, to: string, body?: object) => {
      for (const [who, status] of refusals) {
        const answer = await call(to, headers[who], method, body);
        expect([who, method, answer.status]).toEqual([who, method, status]);
        expect(answer.text).not.toMatch(/Zanzibar|acme/);
      }
    };
    await refused('PUT', path, { url });
    expect(await links()).toBe(0);
    expect((await call(path, headers.reader, 'PUT', { url })).status).toBe(204);
    await refused('DELETE', `${path}/${pullRequestId}`);
    expect(await links()).toBe(1);
    expect((await call(`${path}/${pullRequestId}`, headers.reader, 'DELETE')).status).toBe(204);
    expect(await links()).toBe(0);
  });

  it('two readers with the same rights in two workspaces: neither reaches the other by its ids', async () => {
    const [ours, theirs] = [await fixture(), await fixture()];
    const announced: Announced[] = [];
    for (const [at, repoId, word] of [
      [ours, 7, 'Zanzibar'],
      [theirs, 8, 'Mombasa'],
    ] as const) {
      const channelId = await at.channel('PRIVATE', at.web.id);
      await at.connect('CHANNEL', channelId, repoId);
      announced.push(await announce(at, channelId, word));
    }
    const [mine, other] = announced as [Announced, Announced];
    const header = await authorization(stand.apps[0]!, theirs.ids.reader);
    expect(await look(placesOf(ours, mine), header)).toEqual({
      ...NOT_IN_WORKSPACE,
      // Their own notification, about a repository of the same name.
      notifications: '200 shown',
    });
    expect((await call('/notifications', header)).text).not.toContain('Zanzibar');
    // The same addresses in their own workspace show their own pull request only.
    const own = placesOf(theirs, other);
    for (const path of [own.card, own.history, own.source, own.linked, own.feed, own.saved]) {
      const { text } = await call(path, header);
      expect(text).toContain('Mombasa');
      expect(text).not.toContain('Zanzibar');
    }

    // One address of a pull request, two records of it: each links the one of their own repository.
    const url = 'https://github.com/acme/secret/pull/2';
    for (const [at, { pullRequestId }] of [
      [ours, mine],
      [theirs, other],
    ] as const) {
      const reader = await authorization(stand.apps[0]!, at.ids.reader);
      const path = `/workspaces/${at.slug}/projects/WEB/tasks/WEB-2/pull-requests`;
      expect((await call(path, reader, 'PUT', { url })).status).toBe(204);
      const links = await stand.prisma.taskPullRequest.findMany({
        where: { manual: true, task: { projectId: at.web.id } },
        select: { pullRequestId: true },
      });
      expect(links).toEqual([{ pullRequestId }]);
    }
  });

  it('a support session is shown nothing of it at any place, whoever it acts as', async () => {
    const at = await fixture();
    const channelId = await at.channel('PUBLIC', at.web.id);
    await at.connect('PROJECT', channelId);
    const there = placesOf(at, await announce(at, channelId));
    for (const who of ['reader', 'admin'] as const) {
      const own = await authorization(stand.apps[0]!, at.ids[who]);
      expect([who, await look(there, own)]).toEqual([who, SHOWN]);
      const support = await impersonate(stand, at.ids[who]);
      expect([who, await look(there, support)]).toEqual([
        who,
        // It reads the PUBLIC channel, without the text of this message.
        {
          ...everywhere('200'),
          ...{ connection: '403', savedHere: '403', saved: '403', notifications: '403' },
        },
      ]);
    }
  });
});

// The pull requests in the card of a task, on real Postgres and Redis (UL-333): who is answered what,
// what the list holds, and who is told that it changed, how often and when. The worker's processor is
// called directly, so each test decides the order of the deliveries.
import { randomUUID } from 'node:crypto';
import {
  ListTaskPullRequestsResponseSchema,
  TASK_PULL_REQUESTS_CHANGED_EVENT,
  TaskPullRequestsChangedEvent,
} from '@app/contracts';
import { ConfigService } from '@nestjs/config';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  defaultRelayClientFactory,
  RedisRelayPublisher,
} from '../../src/core/realtime/redis-relay.publisher.js';
import { recordEvents } from './support/events.js';
import { CLOSED, MERGED, titled, useGithubBoard } from './support/github-board.js';
import { useGithubDeliveries } from './support/github-deliveries.js';
import { authorization } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';
import { caseTimeout, WAIT } from './support/wait.js';

const stand = useStand({
  instances: ['test-api-1', 'test-api-2'],
  rateLimits: NO_RATE_LIMITS,
});
const github = useGithubDeliveries(stand);
const { deliver, review, finish, store, run, failOnceBeforeDone, signalled } = github;
const board = useGithubBoard(stand, github);

const people = [
  'admin', // project admin, reads the private channel
  'reader', // project member, reads it too
  'member', // project member, not in it
  'manager', // workspace admin, outside the project
  'outsider', // workspace member, outside the project
] as const;
type Person = (typeof people)[number];

let ids: Record<Person, string>;
/** The PRIVATE notification channel. */
let channelId: string;

const SHA = 'a1';
const head = (sha: string) => ({ head: { ref: 'x', sha, repo: { id: 186853002 } } });
const WEB_1 = titled('WEB-1 Login', head(SHA));

beforeEach(async () => {
  const { prisma } = stand;
  const { workspaceId } = await prisma.project.findUniqueOrThrow({
    where: { id: board.project().id },
  });
  const entries = await Promise.all(
    people.map(async (name) => {
      const { id } = await prisma.user.create({
        data: {
          name,
          email: `${name}-${randomUUID()}@example.test`,
          passwordHash: '!',
          emailVerifiedAt: new Date(),
          workspaceMemberships: {
            create: { workspaceId, role: name === 'manager' ? 'ADMIN' : 'MEMBER' },
          },
        },
      });
      return [name, id] as const;
    }),
  );
  ids = Object.fromEntries(entries) as Record<Person, string>;
  await prisma.projectMember.createMany({
    data: (['admin', 'reader', 'member'] as const).map((who) => ({
      projectId: board.project().id,
      userId: ids[who],
      role: who === 'admin' ? ('ADMIN' as const) : ('MEMBER' as const),
    })),
  });
  channelId = await channel(['admin', 'reader']);
  await prisma.projectRepo.updateMany({
    data: { visibility: 'CHANNEL', notifyChannelId: channelId },
  });
});

async function channel(readers: Person[]): Promise<string> {
  const { workspaceId } = await stand.prisma.project.findUniqueOrThrow({
    where: { id: board.project().id },
  });
  const { id } = await stand.prisma.channel.create({
    data: {
      workspaceId,
      projectId: board.project().id,
      type: 'PRIVATE',
      name: `c-${randomUUID().slice(0, 8)}`,
      createdById: ids.admin,
      members: { create: readers.map((who) => ({ userId: ids[who], role: 'MEMBER' as const })) },
    },
  });
  return id;
}

async function request(
  method: string,
  path: string,
  { who = 'reader', header, body, replica = 0 }: RequestOptions = {},
) {
  const app = stand.apps[replica]!;
  const response = await fetch(
    `${await app.getUrl()}/api/workspaces/${board.project().slug}/projects/WEB${path}`,
    {
      method,
      headers: {
        authorization: header ?? (await authorization(app, ids[who])),
        'content-type': 'application/json',
      },
      ...(body && { body: JSON.stringify(body) }),
    },
  );
  return { status: response.status, text: await response.text() };
}
interface RequestOptions {
  who?: Person;
  header?: string;
  body?: object;
  replica?: number;
}

const read = (options?: RequestOptions, task = 'WEB-1') =>
  request('GET', `/tasks/${task}/pull-requests`, options);

async function list(who: Person = 'reader', task?: string) {
  const { status, text } = await read({ who }, task);
  expect(status).toBe(200);
  return ListTaskPullRequestsResponseSchema.parse(JSON.parse(text)).pullRequests;
}

const NONE = { status: 200, text: '{"pullRequests":[],"canLink":false}' };

describe('the pull requests of a task (UL-333)', () => {
  it('lists the linked ones by number, with state, review and checks', async () => {
    await deliver('opened', { number: 12, ...titled('WEB-1 Second', { draft: true }) });
    await deliver('review_requested', {
      number: 3,
      pr: { ...WEB_1.pr, requested_reviewers: [{ id: 8, login: 'eve' }] },
    });
    await deliver('opened', { number: 4, ...titled('WEB-2') });
    await finish(SHA, 'failure', { at: 2, numbers: [3] });
    await review('approved', { at: 2, number: 3 });
    const [first, second, ...rest] = await list();
    expect(rest).toEqual([]);
    expect(first).toMatchObject({
      number: 3,
      title: 'WEB-1 Login',
      state: 'OPEN',
      ciState: 'FAILURE',
      reviewState: 'APPROVED',
      reviewRequested: 1,
      source: 'TITLE',
      drives: true,
      manual: false,
    });
    expect(second).toMatchObject({ number: 12, state: 'DRAFT', ciState: null });
    await expect(list('reader', 'WEB-2')).resolves.toMatchObject([{ number: 4 }]);
    const { text } = await read();
    expect(text).not.toMatch(/ciSuites|projectRepoId|headSha/);
  });

  it('follows a merge and a close', async () => {
    await deliver('opened', { number: 2, ...WEB_1 });
    await deliver('opened', { number: 3, ...WEB_1 });
    await deliver('closed', { at: 2, number: 2, pr: { ...WEB_1.pr, ...MERGED } });
    await deliver('closed', { at: 2, number: 3, pr: { ...WEB_1.pr, ...CLOSED } });
    expect((await list()).map(({ state }) => state)).toEqual(['MERGED', 'CLOSED']);
  });

  it('shows only a mention as one that does not move the task', async () => {
    await deliver('opened', { pr: { title: 'Login', body: 'See WEB-1' } });
    await expect(list()).resolves.toMatchObject([{ source: 'BODY', drives: false }]);
  });

  it('answers a member without the right as a project without a repository', async () => {
    const before = await read({ who: 'member' });
    expect(before).toEqual(NONE);
    await deliver('opened', WEB_1);
    await expect(read({ who: 'member' })).resolves.toEqual(before);
    await expect(list('reader')).resolves.toHaveLength(1);
    await stand.prisma.projectRepo.updateMany({ data: { visibility: 'PROJECT' } });
    await expect(list('member')).resolves.toHaveLength(1);
  });

  it('refuses whoever cannot open the task, and the right ends with the next request', async () => {
    await deliver('opened', WEB_1);
    // A workspace admin sees the project but none of its tasks, one that does not exist included.
    for (const task of ['WEB-1', 'WEB-99']) {
      expect((await read({ who: 'manager' }, task)).status).toBe(403);
    }
    expect((await read({ who: 'outsider' })).status).toBe(404);
    expect((await read({}, 'WEB-99')).status).toBe(404);
    await stand.prisma.channelMember.deleteMany({ where: { channelId, userId: ids.reader } });
    await expect(read({ replica: 1 })).resolves.toEqual(NONE);
    await stand.prisma.projectMember.deleteMany({ where: { userId: ids.reader } });
    expect((await read({ replica: 1 })).status).toBe(404);
  });

  it('tells a support session nothing, whoever it acts as', async () => {
    await stand.prisma.projectRepo.updateMany({ data: { visibility: 'PROJECT' } });
    await deliver('opened', WEB_1);
    await expect(list('reader')).resolves.toHaveLength(1);
    const header = await impersonate(stand, ids.reader);
    await expect(read({ header })).resolves.toEqual(NONE);
  });
});

/** Without order: the tasks named and the people told. */
const signals = () =>
  signalled().map(({ userIds, event, payload }) => {
    expect(event).toBe(TASK_PULL_REQUESTS_CHANGED_EVENT);
    return { to: [...userIds].sort(), ...TaskPullRequestsChangedEvent.parse(payload) };
  });

describe('the signal of a changed pull request (UL-333)', () => {
  const signal = (...taskKeys: string[]) => ({
    to: [ids.admin, ids.reader].sort(),
    workspaceSlug: board.project().slug,
    projectKey: 'WEB',
    taskKeys,
  });

  it('goes to those who see the repository, once for all the tasks, and says nothing else', async () => {
    await deliver('opened', titled('WEB-1, WEB-2'));
    expect(signals()).toEqual([signal('WEB-1', 'WEB-2')]);
    expect(signalled()[0]!.payload).not.toHaveProperty('title');
  });

  it('names the task whose link was taken away', async () => {
    await deliver('opened', titled('WEB-1'));
    await deliver('edited', { at: 2, ...titled('WEB-2') });
    expect(signals()).toEqual([signal('WEB-1'), signal('WEB-1', 'WEB-2')]);
  });

  it('is not sent for a pull request without a task, nor for an older event', async () => {
    await deliver('opened', { at: 3, ...titled('No key') });
    await deliver('edited', { at: 4, ...WEB_1 });
    await deliver('synchronize', { at: 2, ...titled('WEB-2') });
    expect(signals()).toEqual([signal('WEB-1')]);
  });

  it('stays quiet through many checks: only a new common result is told', async () => {
    await deliver('opened', WEB_1);
    for (let id = 1; id <= 20; id += 1) await finish(SHA, 'success', { at: 2, id });
    expect(signals()).toHaveLength(2);
    await finish(SHA, 'failure', { at: 3, id: 21 });
    for (let id = 22; id <= 30; id += 1) await finish(SHA, 'failure', { at: 3, id });
    // A check of a commit that is not the head.
    await finish('b2', 'failure', { at: 4, id: 40 });
    expect(signals()).toHaveLength(3);
  });

  it('is sent for a verdict or an ended request, not for a mere comment', async () => {
    await deliver('opened', {
      pr: { ...WEB_1.pr, requested_reviewers: [{ id: 7, login: 'eve' }] },
    });
    await review('approved', { at: 2, user: 8 });
    await review('commented', { at: 3, user: 8 });
    expect(signals()).toHaveLength(2);
    await review('commented', { at: 4, user: 7 });
    expect(signals()).toHaveLength(3);
  });

  it('is sent to every open task by the retry of an event that stopped after its commit', async () => {
    await deliver('opened', WEB_1);
    failOnceBeforeDone();
    // It takes the link of WEB-1 away, which the retry cannot know any more.
    const delivery = await store('edited', { at: 2, ...titled('WEB-2') });
    await expect(run(delivery)).rejects.toThrow('unreachable');
    await expect(run(delivery, 2)).resolves.toBe('DONE');
    await expect(run(delivery)).resolves.toBe('SKIPPED');
    expect(signals()).toEqual([
      signal('WEB-1'),
      signal('WEB-1', 'WEB-2'),
      { ...signal(), taskKeys: null },
    ]);
  });

  it('follows who sees the repository at that moment', async () => {
    await deliver('opened', WEB_1);
    await stand.prisma.channelMember.deleteMany({ where: { channelId, userId: ids.reader } });
    await deliver('edited', { at: 2, ...titled('WEB-1 Again') });
    expect(signals().map(({ to }) => to)).toEqual([[ids.admin, ids.reader].sort(), [ids.admin]]);
  });
});

describe('the signal on the sockets (UL-333)', () => {
  const listen = async (who: Person, replica: number, token?: string) =>
    recordEvents(
      await stand.connect(stand.apps[replica]!, `${who}@${String(replica)}`, {
        as: ids[who],
        ...(token !== undefined && { token }),
      }),
      TASK_PULL_REQUESTS_CHANGED_EVENT,
      (payload) => TaskPullRequestsChangedEvent.parse(payload),
    );
  /** A stray event would have arrived by then. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 500));
  const all = () => ({
    workspaceSlug: board.project().slug,
    projectKey: 'WEB' as const,
    taskKeys: null,
  });

  it(
    'crosses from the worker to both replicas and passes by everybody else',
    async () => {
      const support = (await impersonate(stand, ids.reader)).replace('Bearer ', '');
      const told = [await listen('reader', 0), await listen('reader', 1)];
      const others = [
        await listen('member', 0),
        await listen('manager', 1),
        await listen('reader', 0, support),
      ];
      await deliver('opened', WEB_1);
      const publisher = new RedisRelayPublisher(
        new ConfigService({ REDIS_URL: process.env.REDIS_URL }) as never,
        'test-worker-1',
        defaultRelayClientFactory,
      );
      try {
        await expect.poll(() => publisher.ready, WAIT).toBe(true);
        for (const { userIds, payload } of signalled()) {
          publisher.publishToUsers(
            userIds,
            TASK_PULL_REQUESTS_CHANGED_EVENT,
            payload as TaskPullRequestsChangedEvent,
          );
        }
        await Promise.all(told.map((one) => one.waitForCount(1)));
        await settle();
      } finally {
        await publisher.onApplicationShutdown();
      }
      for (const { events } of told) expect(events).toEqual([{ ...all(), taskKeys: ['WEB-1'] }]);
      for (const { events } of others) expect(events).toEqual([]);
    },
    caseTimeout(2),
  );

  it(
    'tells those who lose the repository, once each, when another channel is chosen',
    async () => {
      await deliver('opened', WEB_1);
      const next = await channel(['admin', 'member']);
      const reader = await listen('reader', 1);
      const member = await listen('member', 0);
      const admin = await listen('admin', 0);
      const outsider = await listen('outsider', 0);
      const change = { who: 'admin' as const, body: { notifyChannelId: next } };
      expect((await request('PATCH', '/github', change)).status).toBe(204);
      for (const one of [reader, member, admin]) await one.waitForCount(1);
      // The same again changes nothing.
      expect((await request('PATCH', '/github', change)).status).toBe(204);
      await settle();
      for (const { events } of [reader, member, admin]) expect(events).toEqual([all()]);
      expect(outsider.events).toEqual([]);
      await expect(read()).resolves.toEqual(NONE);
    },
    caseTimeout(2),
  );

  it(
    'tells those who lose it when it is narrowed, and all of them on a disconnect',
    async () => {
      await stand.prisma.projectRepo.updateMany({ data: { visibility: 'PROJECT' } });
      await deliver('opened', WEB_1);
      const reader = await listen('reader', 0);
      const member = await listen('member', 1);
      const { repoId } = await stand.prisma.projectRepo.findFirstOrThrow();
      const narrow = { visibility: 'CHANNEL', repoId: String(repoId) };
      expect((await request('PATCH', '/github', { who: 'admin', body: narrow })).status).toBe(204);
      await member.waitForCount(1);
      await reader.waitForCount(1);

      expect((await request('DELETE', '/github/repository', { who: 'admin' })).status).toBe(204);
      await reader.waitForCount(2);
      await settle();
      expect(reader.events).toEqual([all(), all()]);
      // They had lost it before.
      expect(member.events).toEqual([all()]);
      await expect(read()).resolves.toEqual(NONE);
    },
    caseTimeout(2),
  );
});

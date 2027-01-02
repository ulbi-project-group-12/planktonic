// One message per pull request in the notification channel, on real Postgres (UL-330): when it is
// posted, that it is posted once whatever runs at the same moment, and who reads it. UL-331: that the
// same message follows the reviews, the checks and the merge, once per change. The worker's
// processor is called directly, so each test decides the order of the deliveries.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import {
  GetMessagesResponse,
  MESSAGE_NEW_EVENT,
  MESSAGE_UPDATED_EVENT,
  type MessageNewEvent,
  MessageResponse,
  type MessageUpdatedEvent,
  PIN_ADDED_EVENT,
  type PinAddedEvent,
  SearchMessagesResponseSchema,
} from '@app/contracts';
import { ConfigService } from '@nestjs/config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultRelayClientFactory,
  RedisRelayPublisher,
} from '../../src/core/realtime/redis-relay.publisher.js';
import type { ChannelType, Prisma } from '../../src/generated/prisma/client.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { PullRequestMessageRepository } from '../../src/modules/github/pull-requests/pull-request-message.repository.js';
import { type EventRecorder, recordEvents } from './support/events.js';
import { titled } from './support/github-board.js';
import {
  type Change,
  connectRepository,
  useGithubDeliveries,
} from './support/github-deliveries.js';
import { authorization, deleteMessage, patchMessage, postMessage } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { waitingOn } from './support/locks.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, WAIT, waitFor } from './support/wait.js';

await vi.hoisted(async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  Object.assign(process.env, {
    GITHUB_APP_ID: '424242',
    GITHUB_APP_WEBHOOK_SECRET: 'int-webhook-secret-330-0123456789abcdef',
    GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    }).privateKey,
    GITHUB_APP_CLIENT_ID: 'Iv23unit330',
    GITHUB_APP_CLIENT_SECRET: 'unit-client-secret-330',
  });
});

const stand = useStand({
  instances: ['test-api-1', 'test-api-2'],
  rateLimits: NO_RATE_LIMITS,
});
const github = useGithubDeliveries(stand);
const {
  store,
  storeReview,
  storeSuite,
  run,
  deliver,
  review,
  finish,
  overtaken,
  failOnceBeforeDone,
  announced,
  messageTransactions,
} = github;

const LOGIN = titled('Login page');
const CLOSED = { state: 'closed', merged: false };
const MERGED = { state: 'closed', merged: true, requested_reviewers: [] };
/** Of the fixture: the head of the pull request and who is asked for a review. */
const SHA = 'ec26c3e57ca3a959ca5aad62de7213c562f8c821';
const REVIEWER = 5346;
const NOTICE = 'Not shown in a support session.';

const people = [
  'admin', // project admin, connected the repository
  'moderator', // another project admin
  'reader', // project member, also in the private channels
  'member', // project member, not in the private channels
  'leaver', // another one
  'manager', // workspace admin, outside the project
] as const;
type Person = (typeof people)[number];

let ids: Record<Person, string>;
let slug: string;
let projectId: string;
/** The notification channel, PUBLIC. */
let prs: string;
let repo: { id: string };

async function channel(type: ChannelType = 'PUBLIC', readers: Person[] = ['reader']) {
  const { workspaceId } = await stand.prisma.project.findUniqueOrThrow({
    where: { id: projectId },
  });
  const { id } = await stand.prisma.channel.create({
    data: {
      workspaceId,
      projectId,
      type,
      name: `c-${randomUUID().slice(0, 8)}`,
      createdById: ids.admin,
      ...(type === 'PRIVATE' && {
        members: { create: readers.map((who) => ({ userId: ids[who], role: 'MEMBER' as const })) },
      }),
    },
  });
  return id;
}

beforeEach(async () => {
  const { prisma } = stand;
  await prisma.githubInstallation.create({
    data: { id: 1, accountId: 1001, accountLogin: 'acme', accountType: 'Organization' },
  });
  const entries = await Promise.all(
    people.map(async (name) => {
      const { id } = await prisma.user.create({
        data: {
          name,
          email: `${name}-${randomUUID()}@example.test`,
          passwordHash: '!',
          emailVerifiedAt: new Date(),
        },
      });
      return [name, id] as const;
    }),
  );
  ids = Object.fromEntries(entries) as Record<Person, string>;
  slug = `it-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const { projects } = await prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: people.map((name) => ({
          userId: ids[name],
          role: name === 'manager' ? ('ADMIN' as const) : ('MEMBER' as const),
        })),
      },
      projects: {
        create: { key: 'WEB', name: 'WEB', boardColumns: { create: [...BASE_BOARD_COLUMNS] } },
      },
    },
    select: { projects: true },
  });
  projectId = projects[0]!.id;
  await prisma.projectMember.createMany({
    data: people
      .filter((name) => name !== 'manager')
      .map((name) => ({
        projectId,
        userId: ids[name],
        role: name === 'admin' || name === 'moderator' ? ('ADMIN' as const) : ('MEMBER' as const),
      })),
  });
  prs = await channel();
  repo = await connectRepository(prisma, projectId);
  await setRepo({ notifyChannelId: prs, connectedById: ids.admin });
});

const setRepo = (data: Prisma.ProjectRepoUncheckedUpdateInput) =>
  stand.prisma.projectRepo.update({ where: { id: repo.id }, data });

const open = (number = 2, change: Change = {}) =>
  deliver('opened', { number, ...LOGIN, ...change });

const posted = () =>
  stand.prisma.message.findMany({ where: { kind: 'GITHUB' }, orderBy: { id: 'asc' } });

async function api(path: string, authorizationHeader: string, method = 'GET', body?: object) {
  return fetch(`${await stand.apps[0]!.getUrl()}/api${path}`, {
    method,
    headers: { authorization: authorizationHeader, 'content-type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }),
  });
}
const as = (who: Person) => authorization(stand.apps[0]!, ids[who]);

async function history(channelId: string, header: string) {
  const response = await api(`/channels/${channelId}/messages`, header);
  expect(response.status).toBe(200);
  return GetMessagesResponse.parse(await response.json()).messages;
}

const moveNotifications = (notifyChannelId: string, header: string) =>
  api(`/workspaces/${slug}/projects/WEB/github`, header, 'PATCH', { notifyChannelId });

/** Waits until somebody waits for a lock of `pid`, and returns who. */
const blockedBy = (pid: number) =>
  waitFor(async () => {
    const waiting = await waitingOn(stand.prisma, pid);
    if (waiting === null) throw new Error('Nobody waits for the lock yet');
    return waiting;
  });

const lockChannel = (tx: Prisma.TransactionClient, id: string) =>
  tx.$queryRaw`SELECT id FROM channels WHERE id = ${id}::uuid FOR UPDATE`;

describe('the message of a pull request (UL-330)', () => {
  it('is posted when the pull request opens, with its author, title and link', async () => {
    const before = await postMessage(stand.apps[0]!, prs, 'hello', randomUUIDv7(), ids.reader);
    expect(before.status).toBe(201);
    await expect(open()).resolves.toBe('DONE');

    const [message, ...rest] = await posted();
    expect(rest).toEqual([]);
    expect(message).toMatchObject({
      channelId: prs,
      seq: 2n,
      authorId: ids.admin,
      parentId: null,
      body:
        '[PR #2](https://github.com/Codertocat/Hello-World/pull/2) Login page · Codertocat ' +
        '· Open · Review requested: 1',
      bodyText: 'PR #2 Login page · Codertocat · Open · Review requested: 1',
    });
    const { id: pullRequestId } = await stand.prisma.pullRequest.findFirstOrThrow();
    await expect(stand.prisma.pullRequestMessage.findMany()).resolves.toEqual([
      { messageId: message!.id, pullRequestId },
    ]);
    const pullRequest = {
      number: 2,
      title: 'Login page',
      url: 'https://github.com/Codertocat/Hello-World/pull/2',
      authorLogin: 'Codertocat',
      state: 'OPEN',
      ciState: null,
      reviewState: null,
      reviewRequested: 1,
    };
    expect(announced()).toEqual([
      {
        scope: { channelId: prs, projectRepoId: repo.id },
        event: MESSAGE_NEW_EVENT,
        // After the commit.
        committed: 1,
        payload: {
          message: expect.objectContaining({
            id: message!.id,
            seq: '2',
            pullRequest,
            isPullRequest: true,
          }) as unknown,
        },
      },
    ]);
    // The history gives what the event gave.
    const [hello, read] = await history(prs, await as('member'));
    expect(read).toEqual((announced()[0]!.payload as MessageNewEvent).message);
    // UL-1137: a message a person wrote has no mark.
    expect(hello).not.toHaveProperty('isPullRequest');
    const [, linked] = await history(prs, await as('reader'));
    expect(linked).toHaveProperty('isPullRequest', true);
    const query = `aroundMessageId=${message!.id}`;
    const around = await api(`/channels/${prs}/messages?${query}`, await as('reader'));
    expect(GetMessagesResponse.parse(await around.json()).messages[1]).toEqual(read);
    const root = await api(`/channels/${prs}/messages/${message!.id}/replies`, await as('reader'));
    expect(await root.json()).toMatchObject({ root: { id: message!.id, isPullRequest: true } });
  });

  it('is there once whatever comes next, and follows the title and the state', async () => {
    const first = await store('opened', LOGIN);
    await run(first);
    await run(first);
    await deliver('edited', { at: 2, ...titled('Other title') });
    await deliver('closed', { at: 3, ...titled('Other title', CLOSED) });
    await deliver('reopened', { at: 4, ...titled('Other title') });
    const messages = await posted();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      bodyText: 'PR #2 Other title · Codertocat · Open · Review requested: 1',
      version: 4,
    });
    expect(announced()).toHaveLength(4);
    // The object is what is known now.
    const [read] = await history(prs, await as('reader'));
    expect(read!.pullRequest).toMatchObject({ title: 'Other title', state: 'OPEN' });
  });

  it.each([
    ['a draft', 'opened', { draft: true }, 1],
    ['one first seen by a later event', 'synchronize', {}, 1],
    ['one that is closed', 'closed', CLOSED, 0],
    ['one that is merged', 'closed', { state: 'closed', merged: true }, 0],
  ])('posts %s only when it is open', async (_, action, pr, count) => {
    await expect(deliver(action, titled('Login page', pr))).resolves.toBe('DONE');
    expect(await posted()).toHaveLength(count);
    expect(announced()).toHaveLength(count);
  });

  it('is posted on a reopen when the close came first', async () => {
    await deliver('closed', { at: 2, ...titled('Login page', CLOSED) });
    // Late: the record stays closed.
    await deliver('opened', { at: 1, ...LOGIN });
    expect(await posted()).toHaveLength(0);
    await deliver('reopened', { at: 3, ...LOGIN });
    expect(await posted()).toHaveLength(1);
  });

  it('mentions nobody and sends nothing to anybody', async () => {
    await open(2, titled(`<!here> <@${ids.reader}>`));
    const [message] = await posted();
    expect(message!.bodyText).toBe(
      `PR #2 (@here) (@${ids.reader}) · Codertocat · Open · Review requested: 1`,
    );
    expect(await stand.prisma.mention.count()).toBe(0);
    expect(await stand.prisma.outbox.count()).toBe(0);
  });
});

describe('a delivery that stops and runs again (UL-330)', () => {
  it('posts the message when the first attempt stopped before it', async () => {
    const id = await store('opened', LOGIN);
    vi.spyOn(PullRequestMessageRepository.prototype, 'bringUpToDate').mockRejectedValueOnce(
      new Error('stopped'),
    );
    await expect(run(id)).rejects.toThrow();
    expect(await stand.prisma.pullRequest.count()).toBe(1);
    expect(await posted()).toHaveLength(0);
    await expect(run(id, 2)).resolves.toBe('DONE');
    expect(github.lastApplied()?.applied).toBe(false);
    expect(await posted()).toHaveLength(1);
    expect(announced()).toHaveLength(1);
  });

  it('keeps one message and tells the clients again when it stopped after the commit', async () => {
    const id = await store('opened', LOGIN);
    failOnceBeforeDone();
    await expect(run(id)).rejects.toThrow();
    // Already in the history, whether the event went out or not.
    const [read] = await history(prs, await as('reader'));
    expect(read).toHaveProperty('pullRequest');
    await expect(run(id, 2)).resolves.toBe('DONE');
    expect(await posted()).toHaveLength(1);
    const events = announced().map(({ payload }) => (payload as MessageNewEvent).message.id);
    expect(events).toEqual([read!.id, read!.id]);
  });

  it('posts nothing from before a reconnect; the next event does', async () => {
    const id = await store('opened', LOGIN);
    vi.spyOn(PullRequestMessageRepository.prototype, 'bringUpToDate').mockRejectedValueOnce(
      new Error('stopped'),
    );
    await expect(run(id)).rejects.toThrow();
    await stand.prisma.projectRepo.delete({ where: { id: repo.id } });
    repo = await connectRepository(stand.prisma, projectId);
    await setRepo({ notifyChannelId: prs });
    await expect(run(id, 2)).resolves.toBe('DONE');
    expect(await stand.prisma.pullRequest.count()).toBe(1);
    expect(await posted()).toHaveLength(0);
    await deliver('synchronize', { at: 2, ...LOGIN });
    expect(await posted()).toHaveLength(1);
  });
});

describe('the notification channel (UL-330)', () => {
  it.each([
    ['is not chosen', () => setRepo({ notifyChannelId: null })],
    [
      'is archived',
      () => stand.prisma.channel.update({ where: { id: prs }, data: { archivedAt: new Date() } }),
    ],
  ])('no message when it %s; one in the next channel at the next event', async (_, arrange) => {
    await arrange();
    await expect(open()).resolves.toBe('DONE');
    expect(await posted()).toHaveLength(0);
    const next = await channel();
    await setRepo({ notifyChannelId: next });
    await deliver('synchronize', { at: 2, ...LOGIN });
    expect(await posted()).toMatchObject([{ channelId: next }]);
  });

  it('gets no message when it is of another project', async () => {
    const { workspaceId } = await stand.prisma.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    const { id: foreign } = await stand.prisma.channel.create({
      data: {
        workspaceId,
        projectId: (
          await stand.prisma.project.create({ data: { workspaceId, key: 'APP', name: 'APP' } })
        ).id,
        type: 'PUBLIC',
        name: 'foreign',
        createdById: ids.admin,
      },
    });
    // The api never stores one.
    await setRepo({ notifyChannelId: foreign });
    await expect(open()).resolves.toBe('DONE');
    expect(await posted()).toHaveLength(0);
  });

  it('gets a message of its own after a change; the old one stays without the pull request', async () => {
    await open();
    const next = await channel('PRIVATE');
    await setRepo({ notifyChannelId: next });
    const [stale] = await history(prs, await as('member'));
    expect(stale).toMatchObject({ body: expect.stringContaining('Login page') as unknown });
    expect(stale).not.toHaveProperty('pullRequest');
    // UL-1137: still said to be about a pull request.
    expect(stale).toHaveProperty('isPullRequest', true);

    await deliver('synchronize', { at: 2, ...LOGIN });
    expect((await posted()).map(({ channelId }) => channelId)).toEqual([prs, next]);
    const [fresh] = await history(next, await as('reader'));
    expect(fresh).toHaveProperty('pullRequest');
    expect((await history(prs, await as('reader')))[0]).not.toHaveProperty('pullRequest');

    // Back again: the first message is the current one, and no third is posted.
    await setRepo({ notifyChannelId: prs });
    await deliver('synchronize', { at: 3, ...LOGIN });
    expect(await posted()).toHaveLength(2);
    expect((await history(prs, await as('reader')))[0]).toHaveProperty('pullRequest');
  });

  it('counts a deletion in a former channel, also when the first one is chosen again', async () => {
    await open();
    const [first] = await posted();
    await setRepo({ notifyChannelId: await channel() });
    await deliver('synchronize', { at: 2, ...LOGIN });
    const response = await deleteMessage(stand.apps[0]!, prs, first!.id, ids.moderator);
    expect(response.ok).toBe(true);
    for (const [at, next] of [
      [3, prs],
      [4, await channel()],
    ] as const) {
      await setRepo({ notifyChannelId: next });
      await expect(deliver('synchronize', { at, ...LOGIN })).resolves.toBe('DONE');
    }
    expect(await posted()).toHaveLength(2);
  });

  it('is of no use to a disconnected repository; connected again it announces anew', async () => {
    await open();
    await stand.prisma.projectRepo.delete({ where: { id: repo.id } });
    await expect(deliver('synchronize', { at: 2, ...LOGIN })).resolves.toBe('IGNORED');
    const [left] = await history(prs, await as('reader'));
    expect(left).toMatchObject({ body: expect.stringContaining('Login page') as unknown });
    expect(left).not.toHaveProperty('pullRequest');
    expect(left).toHaveProperty('isPullRequest', true);

    repo = await connectRepository(stand.prisma, projectId);
    await setRepo({ notifyChannelId: prs });
    await deliver('synchronize', { at: 3, ...LOGIN });
    expect(await posted()).toHaveLength(2);
  });
});

describe('the stand-in author (UL-330)', () => {
  it('is a project admin when who connected left, then the owner, then nobody', async () => {
    const { prisma } = stand;
    await prisma.projectMember.deleteMany({ where: { userId: ids.admin } });
    await prisma.workspaceMember.deleteMany({ where: { userId: ids.admin } });
    await open(2);
    await prisma.user.update({ where: { id: ids.moderator }, data: { deactivatedAt: new Date() } });
    await prisma.workspaceMember.updateMany({
      where: { userId: ids.manager },
      data: { role: 'OWNER' },
    });
    await open(3);
    await prisma.workspaceMember.updateMany({
      where: { userId: ids.manager },
      data: { role: 'ADMIN' },
    });
    await expect(open(4)).resolves.toBe('DONE');
    expect((await posted()).map(({ authorId }) => authorId)).toEqual([ids.moderator, ids.manager]);
  });

  it('cannot edit the message, whatever version they saw', async () => {
    await open();
    const [message] = await posted();
    for (const version of [1, 7]) {
      const response = await patchMessage(
        stand.apps[0]!,
        prs,
        message!.id,
        'mine',
        version,
        ids.admin,
      );
      expect(response.status).toBe(403);
    }
    expect((await posted())[0]).toEqual(message);
  });

  it('or a moderator can delete it: it never comes back', async () => {
    await open();
    const [message] = await posted();
    const response = await deleteMessage(stand.apps[0]!, prs, message!.id, ids.moderator);
    expect(response.ok).toBe(true);
    // UL-1137: the answer to the deletion says what it was.
    expect(MessageResponse.parse(await response.json())).toMatchObject({ isPullRequest: true });
    await deliver('synchronize', { at: 2, ...LOGIN });
    await setRepo({ notifyChannelId: await channel() });
    await deliver('synchronize', { at: 3, ...LOGIN });
    expect(await posted()).toHaveLength(1);
    const [tombstone] = await history(prs, await as('reader'));
    expect(tombstone).toMatchObject({ body: '', isPullRequest: true });
    expect(tombstone).not.toHaveProperty('pullRequest');
  });
});

describe('who gets the message of a private repository (UL-330)', () => {
  /**
   * Publishes what the worker published the way it does: over Redis, to both replicas. Resolves
   * when `recipients` have one more and a stray event would have reached the others.
   */
  async function relay(...recipients: EventRecorder<MessageNewEvent>[]) {
    const config = new ConfigService({ REDIS_URL: process.env.REDIS_URL });
    const publisher = new RedisRelayPublisher(
      config as never,
      'test-worker-1',
      defaultRelayClientFactory,
    );
    const before = recipients.map(({ events }) => events.length);
    try {
      await expect.poll(() => publisher.ready, WAIT).toBe(true);
      for (const { scope, event, payload } of announced()) {
        await publisher.publishToPeople(
          scope,
          event as typeof MESSAGE_NEW_EVENT | typeof MESSAGE_UPDATED_EVENT,
          payload as MessageNewEvent & MessageUpdatedEvent,
        );
      }
      await Promise.all(recipients.map((recipient, i) => recipient.waitForCount(before[i]! + 1)));
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      await publisher.onApplicationShutdown();
    }
  }

  async function listen(
    who: Person,
    replica: number,
    token?: string,
    event: typeof MESSAGE_NEW_EVENT | typeof MESSAGE_UPDATED_EVENT = MESSAGE_NEW_EVENT,
  ) {
    const app = stand.apps[replica]!;
    const client = await stand.connect(app, `${who}@${String(replica)}`, {
      as: ids[who],
      ...(token !== undefined && { token }),
    });
    return recordEvents<MessageNewEvent>(client, event);
  }

  it.each(['CHANNEL', 'PROJECT'] as const)(
    'the readers of its private channel, live and in the history (%s)',
    async (visibility) => {
      await stand.prisma.projectRepo.updateMany({ data: { isPrivate: true } });
      const hidden = await channel('PRIVATE');
      await setRepo({ notifyChannelId: hidden, visibility });
      const readers = [await listen('reader', 0), await listen('reader', 1)];
      const others = await Promise.all(
        (['member', 'moderator', 'manager'] as const).map((who) => listen(who, 1)),
      );
      await open();
      await relay(...readers);
      for (const { events } of readers) {
        expect(events).toEqual([announced()[0]!.payload]);
        expect(events[0]!.message.pullRequest).toMatchObject({ title: 'Login page' });
      }
      for (const { events } of others) expect(events).toEqual([]);

      expect((await history(hidden, await as('reader')))[0]).toHaveProperty('pullRequest');
      for (const who of ['member', 'moderator', 'manager'] as const) {
        expect((await api(`/channels/${hidden}/messages`, await as(who))).status).toBe(404);
      }
      // Out of the channel, out of its history.
      await stand.prisma.channelMember.deleteMany({ where: { userId: ids.reader } });
      expect((await api(`/channels/${hidden}/messages`, await as('reader'))).status).toBe(404);
    },
    caseTimeout(2),
  );

  it(
    'only who reads the channel at that moment hears of a change (UL-331)',
    async () => {
      const { prisma } = stand;
      // All of them read it at first.
      const hidden = await channel('PRIVATE', [...people]);
      await prisma.projectMember.create({
        data: { projectId, userId: ids.manager, role: 'MEMBER' },
      });
      await setRepo({ notifyChannelId: hidden });
      const support = (await impersonate(stand, ids.reader)).replace('Bearer ', '');
      const reader = await listen('reader', 1, undefined, MESSAGE_UPDATED_EVENT);
      const supporter = await listen('reader', 0, support, MESSAGE_UPDATED_EVENT);
      const others = [
        await listen('member', 0, undefined, MESSAGE_UPDATED_EVENT),
        await listen('leaver', 1, undefined, MESSAGE_UPDATED_EVENT),
        await listen('manager', 0, undefined, MESSAGE_UPDATED_EVENT),
        await listen('moderator', 1, undefined, MESSAGE_UPDATED_EVENT),
      ];
      await open();
      await finish(SHA, 'failure', { at: 2 });
      await relay(reader, ...others);
      const first = announced()[1]!.payload;
      for (const { events } of [reader, ...others]) expect(events).toEqual([first]);

      // Each loses one thing and keeps the rest, the membership of the channel among it.
      await prisma.channelMember.deleteMany({ where: { userId: ids.member } });
      await prisma.projectMember.deleteMany({ where: { userId: ids.leaver } });
      await prisma.workspaceMember.deleteMany({ where: { userId: ids.manager } });
      await prisma.user.update({
        where: { id: ids.moderator },
        data: { deactivatedAt: new Date() },
      });
      // Only the next change is sent from here on.
      announced().length = 0;
      await review('approved', { at: 3, user: REVIEWER });
      await relay(reader);
      expect(reader.events).toEqual([first, announced()[0]!.payload]);
      expect(reader.events[1]!.message.pullRequest).toMatchObject({
        ciState: 'FAILURE',
        reviewState: 'APPROVED',
      });
      for (const { events } of others) expect(events).toEqual([first]);
      expect(supporter.events).toEqual([]);
    },
    caseTimeout(4),
  );

  it('nobody live once the channel is not the notification channel any more', async () => {
    const reader = await listen('reader', 0);
    await open();
    await setRepo({ notifyChannelId: await channel() });
    await relay();
    expect(reader.events).toEqual([]);
  });

  it('nobody live hears of a pin in a former channel; the next read has it', async () => {
    const app = stand.apps[0]!;
    const client = await stand.connect(app, 'reader', { as: ids.reader });
    const pins = recordEvents<PinAddedEvent>(client, PIN_ADDED_EVENT);
    await open();
    await open(3);
    const [first, second] = await posted();
    const reader = await as('reader');
    const pin = async (id: string) => {
      expect((await api(`/channels/${prs}/pins/${id}`, reader, 'PUT')).ok).toBe(true);
    };
    await pin(first!.id);
    await pins.waitForCount(1);
    await setRepo({ notifyChannelId: await channel() });
    await pin(second!.id);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(pins.events.map((event) => event.pin.messageId)).toEqual([first!.id]);
    const read = await api(`/channels/${prs}/pins`, reader);
    expect(await read.text()).toContain(second!.id);
  });

  it(
    'a support session learns that it is there, never what it says',
    async () => {
      const header = await impersonate(stand, ids.reader);
      const support = await listen('reader', 0, header.replace('Bearer ', ''));
      const own = await listen('reader', 0);
      await open();
      await relay(own);
      expect(own.events).toHaveLength(1);
      expect(support.events).toEqual([]);

      const [message] = await posted();
      const reader = await as('reader');
      const pin = await api(`/channels/${prs}/pins/${message!.id}`, reader, 'PUT');
      expect(pin.ok).toBe(true);
      const task = await api(`/workspaces/${slug}/projects/WEB/tasks`, reader, 'POST', {
        title: 'Look at it',
        sourceMessageId: message!.id,
      });
      expect(task.status).toBe(201);

      const reads = [
        `/channels/${prs}/messages`,
        `/channels/${prs}/messages?aroundSeq=1`,
        `/channels/${prs}/messages/${message!.id}/replies`,
        `/channels/${prs}/pins`,
        `/workspaces/${slug}/projects/WEB/tasks/WEB-1`,
      ];
      for (const path of reads) {
        const [seen, shown] = await Promise.all(
          [header, reader].map(async (auth) => {
            const response = await api(path, auth);
            expect([path, response.status]).toEqual([path, 200]);
            return response.text();
          }),
        );
        // The person sees the title at the same address.
        expect(shown).toContain('Login page');
        expect(seen).toContain(NOTICE);
        expect(seen).not.toContain('Login page');
        expect(seen).not.toContain('pullRequest');
        // UL-1137: the mark says what the notice in the place of the text says already. A task
        // carries no message.
        expect(seen?.includes('"isPullRequest":true')).toBe(!path.includes('/tasks/'));
      }
    },
    caseTimeout(2),
  );

  it('is found in the search by who reads the channel, and by no support session', async () => {
    await open();
    const [message] = await posted();
    const find = async (header: string, q: string) => {
      const query = new URLSearchParams({ q }).toString();
      const response = await api(`/workspaces/${slug}/search/messages?${query}`, header);
      expect(response.status).toBe(200);
      return SearchMessagesResponseSchema.parse(await response.json()).items.map(({ id }) => id);
    };
    // The second one is found by similarity.
    for (const q of ['login', 'logni page']) {
      expect(await find(await as('member'), q)).toEqual([message!.id]);
      expect(await find(await as('manager'), q)).toEqual([]);
      expect(await find(await impersonate(stand, ids.member), q)).toEqual([]);
    }
  });

  it('a forwarded copy is plain text', async () => {
    await open();
    const [message] = await posted();
    const target = await channel();
    const reader = await as('reader');
    const response = await api(`/channels/${prs}/messages/${message!.id}/forward`, reader, 'POST', {
      targetChannelId: target,
      clientMsgId: randomUUIDv7(),
    });
    expect(response.status).toBe(201);
    const forwarded = MessageResponse.parse(await response.json());
    expect(forwarded).not.toHaveProperty('pullRequest');
    // The copy is the sender's own message: no mark (UL-1137).
    expect(forwarded).not.toHaveProperty('isPullRequest');
    const [copy] = await history(target, reader);
    expect(JSON.stringify(copy)).toContain('Login page');
    expect(copy).not.toHaveProperty('pullRequest');
    expect(copy).not.toHaveProperty('isPullRequest');
  });
});

describe('at the same moment (UL-330)', () => {
  it(
    'two deliveries of one pull request give one message',
    async () => {
      const [first, second] = [
        await store('opened', LOGIN),
        await store('synchronize', { at: 2, ...LOGIN }),
      ];
      let other: Promise<unknown> | undefined;
      // The first one has written the record and waits to write the message; the second one waits for it.
      const result = await overtaken(
        (tx) => lockChannel(tx, prs),
        first,
        async (pid) => {
          other = run(second);
          other.catch(() => undefined);
          await blockedBy(pid);
        },
      );
      expect([result, await other]).toEqual(['DONE', 'DONE']);
      expect(await posted()).toMatchObject([{ seq: 1n }]);
      expect(announced()).toHaveLength(1);
      // A deadlock would be retried and pass unseen.
      expect(messageTransactions()).toBe(2);
    },
    caseTimeout(2),
  );

  it(
    'deliveries and a person write next to each other, each message once',
    async () => {
      const rounds = 10;
      for (let round = 1; round <= rounds; round += 1) {
        const number = 10 + round;
        const pair = [
          await store('opened', { number, ...LOGIN }),
          await store('synchronize', { number, at: 2, ...LOGIN }),
        ];
        const [sent, ...results] = await Promise.all([
          postMessage(stand.apps[1]!, prs, 'hello', randomUUIDv7(), ids.reader),
          ...pair.map((id) => run(id)),
        ]);
        expect([sent.status, ...results]).toEqual([201, 'DONE', 'DONE']);
      }
      const messages = await stand.prisma.message.findMany({ orderBy: { seq: 'asc' } });
      expect(messages.map(({ seq }) => Number(seq))).toEqual(
        Array.from({ length: 2 * rounds }, (_, index) => index + 1),
      );
      expect(messages.filter(({ kind }) => kind === 'GITHUB')).toHaveLength(rounds);
      expect(messageTransactions()).toBe(2 * rounds);
    },
    caseTimeout(2),
  );

  it(
    'a change of the channel waits for the message, which goes to the old one',
    async () => {
      const next = await channel();
      const admin = await as('admin');
      let change: Promise<Response> | undefined;
      const result = await overtaken(
        (tx) => lockChannel(tx, prs),
        await store('opened', LOGIN),
        async (pid) => {
          change = moveNotifications(next, admin);
          change.catch(() => undefined);
          await blockedBy(pid);
        },
      );
      expect([result, (await change!).status]).toEqual(['DONE', 204]);
      expect(await posted()).toMatchObject([{ channelId: prs }]);
      expect(messageTransactions()).toBe(1);
      await expect(stand.prisma.projectRepo.findFirst()).resolves.toMatchObject({
        notifyChannelId: next,
      });
    },
    caseTimeout(2),
  );

  it(
    'the message waits for a change of the channel and goes to the new one',
    async () => {
      const next = await channel();
      const admin = await as('admin');
      const id = await store('opened', LOGIN);
      const { change, delivery } = await stand.prisma.$transaction(
        async (tx) => {
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          await lockChannel(tx, next);
          // It holds the connection and waits for the new channel.
          const change = moveNotifications(next, admin);
          change.catch(() => undefined);
          const pid = await blockedBy(holder!.pid);
          const delivery = run(id);
          delivery.catch(() => undefined);
          await blockedBy(pid);
          return { change: [change], delivery: [delivery] };
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS + WAIT.timeout },
      );
      expect([(await change[0]!).status, await delivery[0]]).toEqual([204, 'DONE']);
      expect(await posted()).toMatchObject([{ channelId: next }]);
      expect(messageTransactions()).toBe(1);
    },
    caseTimeout(2),
  );

  it('no message when the one in the former channel is deleted meanwhile', async () => {
    await open();
    const [former] = await posted();
    const next = await channel();
    await setRepo({ notifyChannelId: next });
    const result = await overtaken(
      (tx) =>
        tx.message.update({
          where: { id: former!.id },
          data: { deletedAt: new Date(), body: '', bodyText: '' },
        }),
      await store('synchronize', { at: 2, ...LOGIN }),
    );
    expect(result).toBe('DONE');
    expect(await posted()).toHaveLength(1);
    // No number of the channel is lost.
    await expect(
      stand.prisma.channel.findUniqueOrThrow({ where: { id: next } }),
    ).resolves.toMatchObject({ lastSeq: 0n });
    expect(messageTransactions()).toBe(2);
  });

  it('no message in a channel that is archived meanwhile', async () => {
    const result = await overtaken(
      (tx) => tx.channel.update({ where: { id: prs }, data: { archivedAt: new Date() } }),
      await store('opened', LOGIN),
    );
    expect(result).toBe('DONE');
    expect(await posted()).toHaveLength(0);
    await expect(
      stand.prisma.channel.findUniqueOrThrow({ where: { id: prs } }),
    ).resolves.toMatchObject({ lastSeq: 0n });
  });

  it('no message of a repository that is disconnected meanwhile', async () => {
    await open(3);
    const id = await store('opened', LOGIN);
    const before = (await posted()).length;
    const result = await overtaken((tx) => tx.projectRepo.delete({ where: { id: repo.id } }), id);
    expect(result).toBe('IGNORED');
    expect(await posted()).toHaveLength(before);
  });
});

describe('the message follows the pull request (UL-331)', () => {
  /** The words after the author, the version, and the events sent so far with their versions. */
  async function current() {
    const messages = await posted();
    expect(messages).toHaveLength(1);
    const [message] = messages;
    return {
      words: message!.bodyText.split(' Codertocat · ')[1],
      version: message!.version,
      events: announced().map(({ event, payload }) => [
        event,
        (payload as MessageUpdatedEvent).message.version,
      ]),
    };
  }
  const NEW = [MESSAGE_NEW_EVENT, 1];
  const updated = (version: number) => [MESSAGE_UPDATED_EVENT, version];

  it('checks, a review and the merge change the one message, each once', async () => {
    await open();
    const [first] = await posted();
    await expect(finish(SHA, 'failure', { at: 2 })).resolves.toBe('DONE');
    expect(await current()).toEqual({
      words: 'Open · Checks failed · Review requested: 1',
      version: 2,
      events: [NEW, updated(2)],
    });
    await expect(review('approved', { at: 3, user: REVIEWER })).resolves.toBe('DONE');
    expect((await current()).words).toBe('Open · Checks failed · Approved');
    await deliver('closed', { at: 4, ...titled('Login page', MERGED) });
    expect(await current()).toEqual({
      words: 'Merged · Checks failed · Approved',
      version: 4,
      events: [NEW, updated(2), updated(3), updated(4)],
    });

    // The same row in the same place, not "edited", nobody mentioned and nothing sent to a phone.
    const [last] = await posted();
    expect(last).toMatchObject({ id: first!.id, seq: 1n, editedAt: null });
    expect(await stand.prisma.mention.count()).toBe(0);
    expect(await stand.prisma.outbox.count()).toBe(0);
    await expect(
      stand.prisma.channel.findUniqueOrThrow({ where: { id: prs } }),
    ).resolves.toMatchObject({ lastSeq: 1n });

    // The history gives what the last event gave.
    const { scope, payload } = announced().at(-1)!;
    expect(scope).toEqual({ channelId: prs, projectRepoId: repo.id });
    const [read] = await history(prs, await as('member'));
    expect(read).toEqual((payload as MessageUpdatedEvent).message);
    expect(read!.pullRequest).toEqual({
      number: 2,
      title: 'Login page',
      url: 'https://github.com/Codertocat/Hello-World/pull/2',
      authorLogin: 'Codertocat',
      state: 'MERGED',
      ciState: 'FAILURE',
      reviewState: 'APPROVED',
      reviewRequested: 0,
    });
  });

  it('many checks of one push change it once', async () => {
    await open();
    for (const id of [1, 2, 3, 4, 5]) await finish(SHA, 'success', { at: 1 + id, id });
    expect(await current()).toEqual({
      words: 'Open · Checks passed · Review requested: 1',
      version: 2,
      events: [NEW, updated(2)],
    });
  });

  it('a delivery that comes again, or is behind, changes nothing', async () => {
    await open();
    await deliver('synchronize', {
      at: 3,
      ...titled('Login page', { head: { ref: 'x', sha: 'b2', repo: { id: 186853002 } } }),
    });
    const failed = await storeSuite('b2', 'failure', { at: 4 });
    await expect(run(failed)).resolves.toBe('DONE');
    const before = await current();
    expect(before).toMatchObject({ version: 2, events: [NEW, updated(2)] });

    await expect(run(failed)).resolves.toBe('SKIPPED');
    await finish('b2', 'failure', { at: 4 });
    // A result of the former commit, and an edit from before the push.
    await finish(SHA, 'success', { at: 5, id: 9 });
    await deliver('edited', { at: 2, ...titled('Old title') });
    await review('commented', { at: 6 });
    expect(await current()).toEqual(before);
  });

  it('a retry finishes a change that stopped before the message', async () => {
    await open();
    const id = await storeReview('changes_requested', { at: 2 });
    vi.spyOn(PullRequestMessageRepository.prototype, 'bringUpToDate').mockRejectedValueOnce(
      new Error('stopped'),
    );
    await expect(run(id)).rejects.toThrow();
    expect(await current()).toMatchObject({ version: 1 });
    await expect(run(id, 2)).resolves.toBe('DONE');
    expect(await current()).toEqual({
      words: 'Open · Changes requested · Review requested: 1',
      version: 2,
      events: [NEW, updated(2)],
    });
  });

  it.each([
    ['review', () => storeReview('approved', { at: 2 })],
    ['check', () => storeSuite(SHA, 'success', { at: 2 })],
    ['merge', () => store('closed', { at: 2, ...titled('Login page', MERGED) })],
  ])('a retry of a %s tells the clients again and changes nothing', async (_, stored) => {
    // Received before the delivery under test, so only the update is repeated.
    await open();
    const id = await stored();
    failOnceBeforeDone();
    await expect(run(id)).rejects.toThrow('unreachable');
    await expect(run(id, 2)).resolves.toBe('DONE');
    expect(await current()).toMatchObject({
      version: 2,
      events: [NEW, updated(2), updated(2)],
    });
  });

  it('a review from before a reconnect posts nothing; the next one does', async () => {
    const old = await storeReview('approved', { at: 2 });
    await stand.prisma.projectRepo.delete({ where: { id: repo.id } });
    repo = await connectRepository(stand.prisma, projectId);
    await open();
    await setRepo({ notifyChannelId: prs });
    await expect(run(old)).resolves.toBe('DONE');
    expect(await posted()).toHaveLength(0);
    await review('approved', { at: 3 });
    expect(await current()).toMatchObject({
      words: 'Open · Approved · Review requested: 1',
      version: 1,
    });
  });

  it('a deleted message is neither changed nor posted again', async () => {
    await open();
    const [message] = await posted();
    const response = await deleteMessage(stand.apps[0]!, prs, message!.id, ids.moderator);
    expect(response.ok).toBe(true);
    const tombstone = await posted();
    await review('approved', { at: 2 });
    await finish(SHA, 'failure', { at: 3 });
    expect(await posted()).toEqual(tombstone);
    expect(announced()).toHaveLength(1);
  });

  it('nor one that is deleted at that moment', async () => {
    await open();
    const [message] = await posted();
    const result = await overtaken(
      (tx) =>
        tx.message.update({
          where: { id: message!.id },
          data: { deletedAt: new Date(), body: '', bodyText: '', version: { increment: 1 } },
        }),
      await storeSuite(SHA, 'failure', { at: 2 }),
    );
    expect(result).toBe('DONE');
    expect(await posted()).toMatchObject([{ body: '', bodyText: '', version: 2 }]);
    expect(announced()).toHaveLength(1);
    expect(messageTransactions()).toBe(2);
  });

  it('after a change of the channel the old message stays; only an open one gets another', async () => {
    await open(2);
    await open(3);
    await deliver('closed', { number: 3, at: 2, ...titled('Login page', MERGED) });
    const before = await posted();
    const next = await channel();
    await setRepo({ notifyChannelId: next });
    await finish(SHA, 'failure', { at: 3, numbers: [2, 3] });
    const after = await posted();
    expect(after.slice(0, 2)).toEqual(before);
    expect(after.slice(2)).toMatchObject([
      {
        channelId: next,
        version: 1,
        bodyText: 'PR #2 Login page · Codertocat · Open · Checks failed · Review requested: 1',
      },
    ]);
  });

  it('an archived channel keeps its message; the next event after that changes it', async () => {
    await open();
    const archive = (archivedAt: Date | null) =>
      stand.prisma.channel.update({ where: { id: prs }, data: { archivedAt } });
    await archive(new Date());
    await expect(finish(SHA, 'failure', { at: 2 })).resolves.toBe('DONE');
    expect(await current()).toMatchObject({ version: 1, events: [NEW] });
    await archive(null);
    await review('approved', { at: 3 });
    expect(await current()).toMatchObject({
      words: 'Open · Checks failed · Approved · Review requested: 1',
      version: 2,
    });
  });

  it(
    'a merge and a check at the same moment are both in it',
    async () => {
      await open();
      const merge = await store('closed', { at: 3, ...titled('Login page', MERGED) });
      let other: Promise<unknown> | undefined;
      // The check has its result and waits to write the message; the merge waits for the check.
      const result = await overtaken(
        (tx) => lockChannel(tx, prs),
        await storeSuite(SHA, 'success', { at: 2 }),
        async (pid) => {
          other = run(merge);
          other.catch(() => undefined);
          await blockedBy(pid);
        },
      );
      expect([result, await other]).toEqual(['DONE', 'DONE']);
      expect(await current()).toEqual({
        words: 'Merged · Checks passed',
        version: 3,
        events: [NEW, updated(2), updated(3)],
      });
      // A deadlock would be retried and pass unseen.
      expect(messageTransactions()).toBe(3);
    },
    caseTimeout(2),
  );

  it('changes, a deletion and people who write do not wait for each other in a circle', async () => {
    const numbers = [11, 12, 13, 14];
    for (const number of numbers) await open(number);
    const messages = await posted();
    const before = messageTransactions();
    const results = await Promise.all([
      ...numbers.map(async (number) => run(await storeReview('approved', { at: 2, number }))),
      run(await storeSuite(SHA, 'failure', { at: 2, numbers })),
      ...messages.slice(0, 2).map(async ({ id }) => {
        const response = await deleteMessage(stand.apps[1]!, prs, id, ids.moderator);
        return response.ok;
      }),
      postMessage(stand.apps[1]!, prs, 'hello', randomUUIDv7(), ids.reader).then(({ ok }) => ok),
    ]);
    expect(new Set(results)).toEqual(new Set(['DONE', true]));
    for (const { deletedAt, bodyText, body } of (await posted()).slice(2)) {
      expect(deletedAt).toBeNull();
      expect(bodyText).toContain(' · Open · Checks failed · Approved');
      expect(body).toContain(' · Open · Checks failed · Approved');
    }
    expect((await posted()).slice(0, 2).map(({ body }) => body)).toEqual(['', '']);
    // One each: a deadlock would add its retry.
    expect(messageTransactions() - before).toBe(2 * numbers.length);
  });
});

describe('unread to its stand-in author as to every other reader (UL-1044)', () => {
  interface Unread {
    lastReadSeq: string;
    unreadCount: number;
  }
  const say = async (who: Person) => {
    const response = await postMessage(stand.apps[0]!, prs, 'hello', randomUUIDv7(), ids[who]);
    expect(response.status).toBe(201);
  };
  /** The badge in the channel list. */
  const badge = async (who: Person) => {
    const response = await api(`/workspaces/${slug}/projects/WEB/channels`, await as(who));
    expect(response.status).toBe(200);
    const list = (await response.json()) as (Unread & { id: string })[];
    const { lastReadSeq, unreadCount } = list.find(({ id }) => id === prs)!;
    return { lastReadSeq, unreadCount };
  };
  /** The answer to "mark read". */
  const read = async (who: Person, seq: string) => {
    const response = await api(`/channels/${prs}/read`, await as(who), 'POST', { seq });
    expect(response.status).toBe(200);
    const { lastReadSeq, unreadCount } = (await response.json()) as Unread;
    return { lastReadSeq, unreadCount };
  };

  it('in the list, in the answer to a mark and in the list again', async () => {
    await say('admin');
    await read('reader', '1');
    await open(2);
    await open(3);
    for (const who of ['admin', 'reader'] as const) {
      expect(await badge(who)).toEqual({ lastReadSeq: '1', unreadCount: 2 });
      expect(await read(who, '2')).toEqual({ lastReadSeq: '2', unreadCount: 1 });
      expect(await badge(who)).toEqual({ lastReadSeq: '2', unreadCount: 1 });
      expect(await read(who, '3')).toEqual({ lastReadSeq: '3', unreadCount: 0 });
      expect(await badge(who)).toEqual({ lastReadSeq: '3', unreadCount: 0 });
    }
  });

  it('a message they write after it does not mark it read, and is not unread itself', async () => {
    await say('admin');
    await open();
    await say('admin');
    await say('admin');
    expect(await badge('admin')).toEqual({ lastReadSeq: '1', unreadCount: 1 });
    expect(await read('admin', '2')).toEqual({ lastReadSeq: '2', unreadCount: 0 });
    // Nothing is unread before the next one: the pointer goes with it again.
    await say('admin');
    expect(await badge('admin')).toEqual({ lastReadSeq: '5', unreadCount: 0 });
  });

  it('a change of it is nothing new, and a deletion keeps its position', async () => {
    await say('admin');
    await open();
    await read('admin', '2');
    await deliver('closed', { at: 2, ...titled('Login page', MERGED) });
    expect(await badge('admin')).toEqual({ lastReadSeq: '2', unreadCount: 0 });

    await open(3);
    const message = (await posted()).at(-1)!;
    const response = await deleteMessage(stand.apps[0]!, prs, message.id, ids.moderator);
    expect(response.ok).toBe(true);
    await say('admin');
    expect(await badge('admin')).toEqual({ lastReadSeq: '2', unreadCount: 1 });
    expect(await read('admin', '3')).toEqual({ lastReadSeq: '3', unreadCount: 0 });
  });

  it('is counted the same way in the list of groups, which has a query of its own', async () => {
    const { workspaceId } = await stand.prisma.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    const members = ['admin', 'reader', 'member'] as const;
    const group = await stand.prisma.channel.create({
      data: {
        workspaceId,
        type: 'GROUP',
        createdById: ids.admin,
        lastSeq: 3n,
        members: { create: members.map((who) => ({ userId: ids[who], role: 'MEMBER' as const })) },
      },
    });
    // No pull request message is ever posted there: only the rule of the query is asked.
    const message = { channelId: group.id, authorId: ids.admin, body: 'x', bodyText: 'x' };
    await stand.prisma.message.createMany({
      data: (['USER', 'GITHUB', 'STANDUP'] as const).map((kind, index) => ({
        ...message,
        kind,
        seq: BigInt(index + 1),
        clientMsgId: randomUUIDv7(),
      })),
    });
    const count = async (who: Person) => {
      const path = `/workspaces/${slug}/group-conversations`;
      const response = await api(path, await as(who));
      expect(response.status).toBe(200);
      return ((await response.json()) as Unread[]).map(({ unreadCount }) => unreadCount);
    };
    expect(await count('admin')).toEqual([1]);
    expect(await count('reader')).toEqual([3]);
  });
});

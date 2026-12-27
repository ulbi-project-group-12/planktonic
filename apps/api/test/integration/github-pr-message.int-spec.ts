// One message per pull request in the notification channel, on real Postgres (UL-330): when it is
// posted, that it is posted once whatever runs at the same moment, and who reads it. The worker's
// processor is called directly, so each test decides the order of the deliveries.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import {
  GetMessagesResponse,
  MESSAGE_NEW_EVENT,
  type MessageNewEvent,
  MessageResponse,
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
const { store, run, deliver, overtaken, failOnceBeforeDone, announced, messageTransactions } =
  github;

const LOGIN = titled('Login page');
const CLOSED = { state: 'closed', merged: false };
const NOTICE = 'Not shown in a support session.';

const people = [
  'admin', // project admin, connected the repository
  'moderator', // another project admin
  'reader', // project member, also in the private channels
  'member', // project member, not in the private channels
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
      body: '[PR #2](https://github.com/Codertocat/Hello-World/pull/2) Login page · Codertocat',
      bodyText: 'PR #2 Login page · Codertocat',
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
          message: expect.objectContaining({ id: message!.id, seq: '2', pullRequest }) as unknown,
        },
      },
    ]);
    // The history gives what the event gave.
    const [, read] = await history(prs, await as('member'));
    expect(read).toEqual((announced()[0]!.payload as MessageNewEvent).message);
  });

  it('is there once whatever comes next, and keeps its text', async () => {
    const first = await store('opened', LOGIN);
    await run(first);
    await run(first);
    await deliver('edited', { at: 2, ...titled('Other title') });
    await deliver('closed', { at: 3, ...titled('Other title', CLOSED) });
    await deliver('reopened', { at: 4, ...titled('Other title') });
    const messages = await posted();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ bodyText: 'PR #2 Login page · Codertocat', version: 1 });
    expect(announced()).toHaveLength(1);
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
    expect(message!.bodyText).toBe(`PR #2 (@here) (@${ids.reader}) · Codertocat`);
    expect(await stand.prisma.mention.count()).toBe(0);
    expect(await stand.prisma.outbox.count()).toBe(0);
  });
});

describe('a delivery that stops and runs again (UL-330)', () => {
  it('posts the message when the first attempt stopped before it', async () => {
    const id = await store('opened', LOGIN);
    vi.spyOn(PullRequestMessageRepository.prototype, 'post').mockRejectedValueOnce(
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
    vi.spyOn(PullRequestMessageRepository.prototype, 'post').mockRejectedValueOnce(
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
    await deliver('synchronize', { at: 2, ...LOGIN });
    await setRepo({ notifyChannelId: await channel() });
    await deliver('synchronize', { at: 3, ...LOGIN });
    expect(await posted()).toHaveLength(1);
    const [tombstone] = await history(prs, await as('reader'));
    expect(tombstone).toMatchObject({ body: '' });
    expect(tombstone).not.toHaveProperty('pullRequest');
  });
});

describe('who gets the message of a private repository (UL-330)', () => {
  /**
   * Publishes what the worker published the way it does: over Redis, to both replicas. Resolves
   * when `recipients` have it and a stray event would have reached the others.
   */
  async function relay(...recipients: EventRecorder<MessageNewEvent>[]) {
    const config = new ConfigService({ REDIS_URL: process.env.REDIS_URL });
    const publisher = new RedisRelayPublisher(
      config as never,
      'test-worker-1',
      defaultRelayClientFactory,
    );
    try {
      await expect.poll(() => publisher.ready, WAIT).toBe(true);
      for (const { scope, payload } of announced()) {
        await publisher.publishToPeople(scope, MESSAGE_NEW_EVENT, payload as MessageNewEvent);
      }
      await Promise.all(recipients.map((recipient) => recipient.waitForCount(1)));
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      await publisher.onApplicationShutdown();
    }
  }

  async function listen(who: Person, replica: number, token?: string) {
    const app = stand.apps[replica]!;
    const client = await stand.connect(app, `${who}@${String(replica)}`, {
      as: ids[who],
      ...(token !== undefined && { token }),
    });
    return recordEvents<MessageNewEvent>(client, MESSAGE_NEW_EVENT);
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
    expect(MessageResponse.parse(await response.json())).not.toHaveProperty('pullRequest');
    const [copy] = await history(target, reader);
    expect(JSON.stringify(copy)).toContain('Login page');
    expect(copy).not.toHaveProperty('pullRequest');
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

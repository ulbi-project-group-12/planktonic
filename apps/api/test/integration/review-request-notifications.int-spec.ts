// A review request on GitHub becomes one notification of the member linked to the asked account
// (UL-346), on real Postgres: once whatever GitHub repeats or reorders, only for whoever sees the
// repository, and with nothing of it left in the center or in Telegram once they do not.
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { beforeEach, describe, expect, it } from 'vitest';
import { AccessService } from '../../src/core/access/access.service.js';
import { ActorContext } from '../../src/core/access/actor-context.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import type { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { NotificationDeliveryRepository } from '../../src/modules/notifications/delivery/notification-delivery.repository.js';
import { TelegramMessageService } from '../../src/modules/notifications/delivery/telegram-message.service.js';
import { NotificationCenterService } from '../../src/modules/notifications/notification-center.service.js';
import { NotificationsRepository } from '../../src/modules/notifications/notifications.repository.js';
import {
  type Change,
  connectRepository,
  createGithubProjects,
  useGithubDeliveries,
} from './support/github-deliveries.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { caseTimeout, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const github = useGithubDeliveries(stand);
const { store, run, deliver, review, overtaken, failOnceBeforeDone, live } = github;

const REVIEWER = { id: 7, login: 'rita' };
const OTHER = { id: 8, login: 'otto' };
/** Who sends the events. */
const SENDER = 9;
const HEAD = 'a'.repeat(40);
const TITLE = 'Rotate the signing keys';
const URL = 'https://github.com/Codertocat/Hello-World/pull/2';
/** Everything that would name the pull request or its repository. */
const SECRETS = /Rotate|Hello-World|github\.com|pull\/2|#2/;

let project: string;
let otherProject: string;
let workspaceId: string;
let channelId: string;
let rita: string;

async function person(name: string, githubId: number | null, projects: string[]): Promise<string> {
  const { id } = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${name}-${randomUUID().slice(0, 8)}@users.invalid`,
      passwordHash: '!',
      ...(githubId !== null && {
        externalAccounts: {
          create: {
            provider: 'github',
            providerAccountId: String(githubId),
            providerLogin: `${name}-hub`,
          },
        },
      }),
    },
    select: { id: true },
  });
  if (projects.length > 0) await join(id, workspaceId, projects);
  return id;
}

async function join(userId: string, workspace: string, projects: string[]): Promise<void> {
  await stand.prisma.workspaceMember.create({
    data: { workspaceId: workspace, userId, role: 'MEMBER' },
  });
  await stand.prisma.projectMember.createMany({
    data: projects.map((projectId) => ({ projectId, userId, role: 'MEMBER' as const })),
  });
}

const LONG_AGO = new Date('2025-01-01T00:00:00Z');

/** The repository is connected to `project` since 2025 and announced in a private channel. */
async function connect(createdAt = LONG_AGO): Promise<void> {
  const { id } = await connectRepository(stand.prisma, project);
  await stand.prisma.projectRepo.update({
    where: { id },
    data: { notifyChannelId: channelId, visibility: 'CHANNEL', createdAt, isPrivate: true },
  });
}

beforeEach(async () => {
  [project, otherProject] = (await createGithubProjects(stand.prisma)) as [string, string];
  ({ workspaceId } = await stand.prisma.project.findUniqueOrThrow({ where: { id: project } }));
  rita = await person('rita', REVIEWER.id, [project]);
  const channel = await stand.prisma.channel.create({
    data: {
      type: 'PRIVATE',
      name: 'pull-requests',
      createdById: rita,
      workspaceId,
      projectId: project,
      members: { create: { userId: rita, role: 'MEMBER' } },
    },
    select: { id: true },
  });
  channelId = channel.id;
  await connect();
});

/** What GitHub sends about pull request 2, with these people asked. */
const event = (at: number, asked: object[], pr: object = {}, change: Change = {}): Change => ({
  at,
  sender: SENDER,
  ...change,
  pr: {
    title: TITLE,
    html_url: URL,
    head: { ref: 'keys', sha: HEAD, repo: { id: 186853002 } },
    requested_reviewers: asked,
    ...pr,
  },
});
const head = (sha: string) => ({ head: { ref: 'keys', sha, repo: { id: 186853002 } } });
const request = (at = 2, pr: object = {}, change: Change = {}): Change =>
  event(at, [REVIEWER], pr, { reviewer: REVIEWER.id, ...change });

const rows = () =>
  stand.prisma.notification.findMany({
    orderBy: { id: 'asc' },
    select: {
      id: true,
      userId: true,
      actorId: true,
      workspaceId: true,
      type: true,
      entityType: true,
      entityId: true,
      payload: true,
      dedupeKey: true,
      readAt: true,
    },
  });
const record = () => stand.prisma.pullRequest.findFirstOrThrow({ select: { id: true } });
/** The heads in the keys of the rows, oldest first. */
const heads = async () => (await rows()).map(({ dedupeKey }) => dedupeKey.split(':')[2]);

function center() {
  return new NotificationCenterService(
    new NotificationsRepository(stand.prisma as unknown as PrismaService),
    stand.apps[0]!.get(AccessService),
    { publish: () => undefined } as unknown as RealtimePublisher,
  );
}
const listed = async (userId = rita) => (await center().list(userId, { limit: 30 })).items;

function compose(notificationId: string) {
  const app = stand.apps[0]!;
  return new TelegramMessageService(
    new NotificationDeliveryRepository(stand.prisma as unknown as PrismaService),
    app.get(AccessService),
    app.get(ConfigService),
  ).compose(notificationId);
}
/** The one row, for somebody with Telegram linked. */
async function requested(): Promise<string> {
  await stand.prisma.user.update({
    where: { id: rita },
    data: { telegramChatId: 346n, telegramLinkedAt: new Date(), locale: 'en' },
  });
  await deliver('review_requested', request());
  return (await rows())[0]!.id;
}

describe('a review request (UL-346)', () => {
  it('gives the linked reviewer one notification with ids only, and tells their open tabs', async () => {
    const ann = await person('ann', SENDER, [project]);
    await expect(deliver('review_requested', request())).resolves.toBe('DONE');
    const { id: pullRequestId } = await record();
    const [row, ...rest] = await rows();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      userId: rita,
      actorId: ann,
      workspaceId,
      type: 'review_requested',
      entityType: 'PULL_REQUEST',
      entityId: pullRequestId,
      payload: {},
      dedupeKey: `review:${pullRequestId}:${HEAD}`,
      readAt: null,
    });
    const events = await stand.prisma.outbox.findMany({ where: { type: 'notification.created' } });
    expect(events.map(({ payload }) => payload)).toEqual([{ notificationId: row!.id }]);
    const pullRequest = {
      id: pullRequestId,
      number: 2,
      title: TITLE,
      url: URL,
      repository: 'Codertocat/Hello-World',
    };
    expect(await listed()).toMatchObject([{ actor: { name: 'ann' }, pullRequest }]);
    expect(live()).toMatchObject([
      {
        room: `user:${rita}`,
        event: 'notification:new',
        payload: { notification: { id: row!.id, pullRequest } },
      },
    ]);
  });

  it('is found by the number of the account, not by its login', async () => {
    await stand.prisma.externalAccount.updateMany({
      where: { userId: rita },
      data: { providerAccountId: '70', providerLogin: REVIEWER.login },
    });
    await expect(deliver('review_requested', request())).resolves.toBe('DONE');
    expect(await rows()).toEqual([]);
    expect(live()).toEqual([]);
  });

  it('of somebody by themself tells nobody', async () => {
    await deliver('review_requested', request(2, {}, { sender: REVIEWER.id }));
    expect(await rows()).toEqual([]);
  });

  it.each([
    ['who is linked to nobody', null],
    ['whose person is outside the workspace', 'stranger'],
  ])('by an account %s has no actor', async (_who, name) => {
    if (name !== null) await person(name, SENDER, []);
    await deliver('review_requested', request());
    expect(await rows()).toMatchObject([{ userId: rita, actorId: null }]);
  });

  it('goes to the workspace of the repository only, whatever others the person is in', async () => {
    const { id: elsewhere } = await stand.prisma.workspace.create({
      data: { name: 'elsewhere', slug: `else-${randomUUID().slice(0, 8)}` },
    });
    const { id: theirs } = await stand.prisma.project.create({
      data: { workspaceId: elsewhere, key: 'WEB', name: 'WEB' },
    });
    await join(rita, elsewhere, [theirs]);
    await deliver('review_requested', request());
    expect(await rows()).toMatchObject([{ userId: rita, workspaceId }]);
  });

  it('of a team, a push, an opening and a removal make no notification', async () => {
    await deliver('opened', event(1, [REVIEWER]));
    await deliver('synchronize', event(2, [REVIEWER], head('b'.repeat(40))));
    await deliver('review_requested', event(3, [REVIEWER], { requested_teams: [{ id: 1 }] }));
    await deliver('review_request_removed', event(4, [], {}, { reviewer: REVIEWER.id }));
    expect(await rows()).toEqual([]);
  });

  it.each([
    ['is not in the project', () => stand.prisma.projectMember.deleteMany()],
    ['does not read the private channel', () => stand.prisma.channelMember.deleteMany()],
    [
      'has a closed account',
      () => stand.prisma.user.updateMany({ data: { deactivatedAt: new Date() } }),
    ],
  ])('tells nobody who %s', async (_state, lose) => {
    await lose();
    await expect(deliver('review_requested', request())).resolves.toBe('DONE');
    expect(await rows()).toEqual([]);
    expect(live()).toEqual([]);
  });

  it('tells each of two people asked in one second', async () => {
    const otto = await person('otto', OTHER.id, [project]);
    await stand.prisma.channelMember.create({
      data: { channelId, userId: otto, role: 'MEMBER' },
    });
    await deliver('review_requested', event(2, [REVIEWER], {}, { reviewer: REVIEWER.id }));
    await deliver('review_requested', event(2, [OTHER], {}, { reviewer: OTHER.id }));
    expect((await rows()).map(({ userId }) => userId)).toEqual([rita, otto]);
  });
});

describe('one notification per person and head (UL-346)', () => {
  it('when the delivery runs again after its commit, and under another GUID', async () => {
    const id = await store('review_requested', request());
    failOnceBeforeDone();
    await expect(run(id)).rejects.toThrow('unreachable');
    await expect(run(id, 2)).resolves.toBe('DONE');
    await expect(run(id)).resolves.toBe('SKIPPED');
    await deliver('review_requested', request());
    expect(await heads()).toEqual([HEAD]);
    expect(await stand.prisma.outbox.count({ where: { type: 'notification.created' } })).toBe(1);
    expect(live()).toHaveLength(1);
  });

  it('when it was read before GitHub sends the event again', async () => {
    await deliver('review_requested', request());
    await center().markRead(rita, (await rows())[0]!.id);
    await deliver('review_requested', request());
    expect(await rows()).toMatchObject([{ readAt: expect.any(Date) as unknown }]);
  });

  it('when the request is taken back and made again; after new commits there is a second', async () => {
    await deliver('review_requested', request(2));
    await deliver('review_request_removed', event(3, [], {}, { reviewer: REVIEWER.id }));
    expect(await heads()).toEqual([HEAD]);
    await deliver('review_requested', request(4));
    expect(await heads()).toEqual([HEAD]);
    const next = 'b'.repeat(40);
    await deliver('synchronize', event(5, [REVIEWER], head(next)));
    expect(await heads()).toEqual([HEAD]);
    await deliver('review_requested', request(6, head(next)));
    expect(await heads()).toEqual([HEAD, next]);
  });

  it(
    'when two webhooks come at once',
    async () => {
      const [first, second] = [
        await store('review_requested', request()),
        await store('review_requested', request()),
      ];
      let other: Promise<unknown> | undefined;
      const result = await overtaken(
        (tx) => tx.$queryRaw`SELECT 1 FROM project_repos FOR NO KEY UPDATE`,
        first,
        async () => {
          other = run(second);
          other.catch(() => undefined);
          await waitFor(async () => {
            const [row] = await stand.prisma.$queryRaw<{ count: bigint }[]>`
              SELECT count(*) FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND query LIKE '%project_repos%'
                AND datname = current_database()`;
            if (row!.count < 2n) throw new Error('The two deliveries do not wait yet');
          });
        },
      );
      expect([result, await other]).toEqual(['DONE', 'DONE']);
      expect(await heads()).toEqual([HEAD]);
      // A deadlock would be retried and pass unseen.
      expect(github.transactions()).toBe(2);
    },
    caseTimeout(2),
  );

  it(
    'while the person changes their account: the request waits for it, in no circle',
    async () => {
      const id = await store('review_requested', request());
      const result = await overtaken(
        // The lock of a new password or a linked Telegram; those take nothing of a repository.
        (tx) => tx.$queryRaw`SELECT 1 FROM users WHERE id = ${rita}::uuid FOR UPDATE`,
        id,
        async (pid) => {
          expect(await waitingOn(stand.prisma, pid)).toBeNull();
        },
      );
      expect(result).toBe('DONE');
      expect(await heads()).toEqual([HEAD]);
      expect(github.transactions()).toBe(1);
    },
    caseTimeout(2),
  );
});

describe('events out of order (UL-346)', () => {
  it('a push that overtakes the request: still one, for the head it was made on', async () => {
    await deliver('synchronize', event(3, [REVIEWER], head('b'.repeat(40))));
    expect(await rows()).toEqual([]);
    await deliver('review_requested', request(2));
    expect(await heads()).toEqual([HEAD]);
  });

  it('a removal that overtakes the request: nobody is asked any more', async () => {
    await deliver('opened', event(1, []));
    await deliver('review_request_removed', event(3, [], {}, { reviewer: REVIEWER.id }));
    await deliver('review_requested', request(2));
    expect(await rows()).toEqual([]);
  });

  it('a review that overtakes the request has answered it', async () => {
    await deliver('opened', event(1, []));
    await review('approved', { at: 3, user: REVIEWER.id });
    await deliver('review_requested', request(2));
    expect(await rows()).toEqual([]);
  });

  describe('a review that comes before any record of the pull request', () => {
    it.each([
      ['of the same second', 2],
      ['of a later one', 3],
    ])('%s has answered the request', async (_when, at) => {
      await review('commented', { at, user: REVIEWER.id });
      await expect(deliver('review_requested', request(2))).resolves.toBe('DONE');
      expect(await rows()).toEqual([]);
    });

    it('has answered it too when the record is made by an older event', async () => {
      await review('approved', { at: 3, user: REVIEWER.id });
      await deliver('opened', event(1, [REVIEWER]));
      await deliver('review_requested', request(2));
      expect(await rows()).toEqual([]);
    });

    it('does not answer a request made after it', async () => {
      await review('changes_requested', { at: 2, user: REVIEWER.id });
      await deliver('review_requested', request(3));
      expect(await heads()).toEqual([HEAD]);
    });

    it('does not answer a request that a newer event still names', async () => {
      await review('changes_requested', { at: 3, user: REVIEWER.id });
      await deliver('synchronize', event(5, [REVIEWER]));
      await deliver('review_requested', request(2));
      expect(await heads()).toEqual([HEAD]);
    });

    it.each([
      ['another person', { user: OTHER.id }],
      ['another pull request', { user: REVIEWER.id, number: 3 }],
      ['another repository', { user: REVIEWER.id, repoId: 99 }],
      ['another installation', { user: REVIEWER.id, installationId: 2 }],
    ])('of %s answers nothing', async (_what, other) => {
      await review('approved', { at: 3, ...other });
      await deliver('review_requested', request(2));
      expect(await heads()).toEqual([HEAD]);
    });
  });

  // GitHub's times are whole seconds, so which of the two came last is not known. Told once too often
  // rather than not at all (docs/notifications.md).
  it('a removal of the same second that overtakes the request does not stop it', async () => {
    await deliver('review_request_removed', event(2, [], {}, { reviewer: REVIEWER.id }));
    await deliver('review_requested', request(2));
    expect(await heads()).toEqual([HEAD]);
  });

  it('a request on a closed pull request is a request, in either order', async () => {
    await deliver('closed', event(3, [REVIEWER], { state: 'closed', merged: true }));
    await deliver('review_requested', request(2));
    expect(await heads()).toEqual([HEAD]);
  });
});

describe('the connection of the repository (UL-346)', () => {
  it('of a repository that is not connected, or by another installation, nothing', async () => {
    await expect(deliver('review_requested', request(2, {}, { installationId: 2 }))).resolves.toBe(
      'IGNORED',
    );
    await stand.prisma.projectRepo.deleteMany();
    await expect(deliver('review_requested', request())).resolves.toBe('IGNORED');
    expect(await rows()).toEqual([]);
  });

  it('nothing of a request from before the connection, however late it comes', async () => {
    const waited = await store('review_requested', request());
    await stand.prisma.projectRepo.deleteMany();
    // Connected again after the delivery reached us, though GitHub's time of the event is later.
    github.startAt(Date.now() + 3_600_000);
    await connect(new Date(Date.now() + 60_000));
    await run(waited);
    const later = await store('review_requested', request(2));
    await run(later);
    expect(await rows()).toEqual([]);

    // Sent again by hand after the connection: the request itself is still older.
    await stand.prisma.projectRepo.updateMany({ data: { createdAt: new Date() } });
    github.startAt(Date.now() - 3_600_000);
    await stand.prisma.pullRequest.deleteMany();
    await deliver('review_requested', request());
    expect(await rows()).toEqual([]);
  });

  it('nothing while the installation is suspended', async () => {
    await stand.prisma.githubInstallation.updateMany({ data: { suspendedAt: new Date() } });
    await deliver('review_requested', request());
    expect(await rows()).toEqual([]);
  });
});

describe('who no longer sees the repository (UL-346)', () => {
  const HIDDEN = {
    type: 'review_requested',
    entityType: 'PULL_REQUEST',
    entityId: '',
    payload: {},
    groupKey: null,
    actor: null,
    message: null,
    task: null,
    pullRequest: null,
  };

  const losses: [string, () => Prisma.PrismaPromise<unknown>][] = [
    ['left the project', () => stand.prisma.projectMember.deleteMany({ where: { userId: rita } })],
    ['left the channel', () => stand.prisma.channelMember.deleteMany({ where: { userId: rita } })],
    [
      'left the workspace',
      () => stand.prisma.workspaceMember.deleteMany({ where: { userId: rita } }),
    ],
    [
      'has no channel to read any more',
      () => stand.prisma.projectRepo.updateMany({ data: { notifyChannelId: null } }),
    ],
  ];

  it.each(losses)('a person who %s: a row without names, no message', async (_state, lose) => {
    await person('ann', SENDER, [project]);
    const id = await requested();
    await lose();
    const items = await listed();
    expect(items).toEqual([expect.objectContaining({ id, ...HIDDEN })]);
    expect(JSON.stringify(items)).not.toMatch(SECRETS);
    expect(await center().unreadCount(rita)).toEqual({ unreadCount: 1 });
    await expect(compose(id)).resolves.toEqual({ skip: 'no_access' });
  });

  it('with the access everything is back, as it is called by then', async () => {
    await requested();
    await stand.prisma.channelMember.deleteMany({ where: { userId: rita } });
    await deliver('edited', event(3, [REVIEWER], { title: 'Renamed' }));
    await stand.prisma.channelMember.create({
      data: { channelId, userId: rita, role: 'MEMBER' },
    });
    expect(await listed()).toMatchObject([{ pullRequest: { number: 2, title: 'Renamed' } }]);
  });

  it('a support session sees no names either', async () => {
    await requested();
    const session = { id: randomUUID(), adminUserId: randomUUID(), parentSessionId: randomUUID() };
    const items = await ActorContext.run(() => listed(), session);
    expect(items).toMatchObject([HIDDEN]);
    expect(JSON.stringify(items)).not.toMatch(SECRETS);
  });

  it('after a disconnect the row names nothing and Telegram gets nothing', async () => {
    const id = await requested();
    await stand.prisma.projectRepo.deleteMany();
    expect(await listed()).toMatchObject([HIDDEN]);
    await expect(compose(id)).resolves.toEqual({ skip: 'source_gone' });
  });

  it('a connection to another project does not show the old request there', async () => {
    await requested();
    await stand.prisma.projectRepo.deleteMany();
    await stand.prisma.projectMember.create({
      data: { projectId: otherProject, userId: rita, role: 'MEMBER' },
    });
    const { id } = await connectRepository(stand.prisma, otherProject);
    await stand.prisma.projectRepo.update({ where: { id }, data: { visibility: 'PROJECT' } });
    expect(await listed()).toMatchObject([HIDDEN]);
  });
});

describe('the Telegram message of a review request (UL-346)', () => {
  it('does not go to who unlinked the account, nor with an address outside GitHub', async () => {
    const id = await requested();
    await stand.prisma.pullRequest.updateMany({ data: { url: 'https://example.org/pull/2' } });
    await expect(compose(id)).resolves.toEqual({ skip: 'source_gone' });
    await stand.prisma.externalAccount.deleteMany({ where: { userId: rita } });
    await expect(compose(id)).resolves.toEqual({ skip: 'outdated' });
  });

  it('names the pull request and ends with its address', async () => {
    await person('ann', SENDER, [project]);
    await expect(compose(await requested())).resolves.toEqual({
      chatId: 346n,
      text: `ann asked for your review of Codertocat/Hello-World#2: ${TITLE}\n${URL}`,
    });
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      'taken back',
      () => deliver('review_request_removed', event(3, [], {}, { reviewer: REVIEWER.id })),
    ],
    ['answered', () => review('commented', { at: 3, user: REVIEWER.id })],
    ['closed', () => deliver('closed', event(3, [REVIEWER], { state: 'closed', merged: false }))],
    ['merged', () => deliver('closed', event(3, [REVIEWER], { state: 'closed', merged: true }))],
  ])('is not sent once the request is %s; the row stays', async (_state, change) => {
    const id = await requested();
    await change();
    await expect(compose(id)).resolves.toEqual({ skip: 'outdated' });
    expect(await listed()).toMatchObject([{ id, pullRequest: { number: 2 } }]);
  });
});

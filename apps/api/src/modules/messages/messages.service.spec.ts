import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../core/access/access.service.js';
import { ActorContext } from '../../core/access/actor-context.js';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { rateLimitedException, UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { PushProducer } from '../push/push.producer.js';
import { ReactionsRepository } from '../reactions/reactions.repository.js';
import { TasksRepository } from '../tasks/tasks.repository.js';
import {
  type MentionTarget,
  type MessageMentions,
  type MessageRow,
  MessagesRepository,
} from './messages.repository.js';
import { MessagesService, toReplyResponse, toResponse } from './messages.service.js';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const AUTHOR = '00000000-0000-7000-8000-000000000002';
const KEY = '019a8f00-0000-7000-8000-000000000004';
const OTHER = '00000000-0000-7000-8000-000000000009';

const row: MessageRow = {
  id: '00000000-0000-7000-8000-000000000003',
  seq: 7n,
  channelId: CHANNEL,
  authorId: AUTHOR,
  clientMsgId: KEY,
  body: 'hello',
  createdAt: new Date('2026-11-16T10:00:00.000Z'),
  editedAt: null,
  version: 1,
  deletedAt: null,
  deletedById: null,
  parentId: null,
  threadSeq: null,
  replyCount: 0,
  lastReplyAt: null,
  kind: 'USER',
  forwardedFromId: null,
  forwardedChannelId: null,
  forwardedBody: null,
  forwardedCreatedAt: null,
};

const publish = vi.fn();
/** Personal events (`user:{id}` rooms): `mention:new`. */
const publishToUser = vi.fn();
const messageCreated = vi.fn();
const assertCanRead = vi.fn<AccessService['assertCanRead']>();
const can = vi.fn<AccessService['can']>();
const canSendMessageFacts = vi.fn<AccessService['canSendMessageFacts']>();
const canReadChannelFacts = vi.fn<AccessService['canReadChannelFacts']>();
const canModerateMessageFacts = vi.fn<AccessService['canModerateMessageFacts']>();
const canDeleteMessageFacts = vi.fn<AccessService['canDeleteMessageFacts']>();
const enforce = vi.fn<UserRateLimits['enforce']>();
const summarize = vi.fn<ReactionsRepository['summarize']>();

const readableChannel = {
  id: CHANNEL,
  type: 'PUBLIC' as const,
  workspaceId: '00000000-0000-7000-8000-000000000005',
  projectId: '00000000-0000-7000-8000-000000000006',
  name: 'channel',
  description: '',
  archivedAt: null,
};

async function setup(repository: Partial<MessagesRepository>, access: Partial<AccessService> = {}) {
  publish.mockReset();
  publishToUser.mockReset();
  messageCreated.mockReset().mockResolvedValue(undefined);
  assertCanRead.mockReset().mockResolvedValue(readableChannel);
  can.mockReset().mockResolvedValue(true);
  canSendMessageFacts.mockReset().mockReturnValue(true);
  canReadChannelFacts.mockReset().mockReturnValue(true);
  canModerateMessageFacts.mockReset().mockReturnValue(false);
  canDeleteMessageFacts.mockReset().mockReturnValue(true);
  enforce.mockReset().mockResolvedValue(undefined);
  summarize.mockReset().mockResolvedValue(new Map());
  const moduleRef = await Test.createTestingModule({
    providers: [
      MessagesService,
      {
        provide: MessagesRepository,
        useValue: {
          findByKey: vi.fn().mockResolvedValue(null),
          findAttachments: vi.fn().mockResolvedValue([]),
          findScheduledText: vi.fn().mockResolvedValue(null),
          ...repository,
        },
      },
      {
        provide: RealtimePublisher,
        useValue: { publishToChannel: publish, publish: publishToUser },
      },
      { provide: PushProducer, useValue: { messageCreated } },
      // The plaques are a history-read concern (UL-284): the unit tests of create/update/delete
      // never list, so a never-called repository double is enough.
      {
        provide: TasksRepository,
        useValue: { findBySourceMessages: vi.fn().mockResolvedValue([]) },
      },
      { provide: ReactionsRepository, useValue: { summarize } },
      {
        provide: AccessService,
        useValue: {
          assertCanRead,
          can,
          canSendMessageFacts,
          canReadChannelFacts,
          canModerateMessageFacts,
          canDeleteMessageFacts,
          ...access,
        },
      },
      MetricsService,
      { provide: UserRateLimits, useValue: { enforce } },
    ],
  }).compile();
  metrics = moduleRef.get(MetricsService);
  return moduleRef.get(MessagesService);
}

/** The registry of the last setup(): each one builds a fresh MetricsService. */
let metrics: MetricsService;

/** How many sends `message_send_latency_seconds` has observed since the last setup(). */
async function observedSends(): Promise<number | undefined> {
  const { values } = await metrics.messageSendLatency.get();
  return values.find((value) => value.metricName === 'message_send_latency_seconds_count')?.value;
}

describe('MessagesService', () => {
  it('maps a created row to the contract response with created: true', async () => {
    const create = vi.fn().mockResolvedValue({ row, created: true });
    const service = await setup({ create });

    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hello')).resolves.toEqual({
      message: {
        id: row.id,
        seq: '7',
        channelId: CHANNEL,
        authorId: AUTHOR,
        clientMsgId: KEY,
        body: 'hello',
        createdAt: '2026-11-16T10:00:00.000Z',
        version: 1,
        editedAt: null,
        deletedAt: null,
        deletedByModerator: false,
      },
      created: true,
    });
    expect(create).toHaveBeenCalledWith(
      CHANNEL,
      AUTHOR,
      KEY,
      'hello',
      expect.any(Function),
      expect.any(Function),
      undefined,
      [],
    );
  });

  it("runs the caller's check in the insert transaction before the mentions, its error unchanged (UL-590)", async () => {
    const calls: string[] = [];
    const tx = {} as never;
    // As the repository does: the callback runs after the insert, and a throw rolls it back.
    const create = vi.fn(async (...args: Parameters<MessagesRepository['create']>) => {
      const mentions = await args[5]!(tx);
      return { row, created: true as const, mentions };
    });
    const filterChannelReaders = vi.fn(() => {
      calls.push('mentions');
      return Promise.resolve([]);
    });
    const service = await setup({ create }, { filterChannelReaders });
    const check = vi.fn(() => {
      calls.push('check');
      return Promise.resolve();
    });

    await service.create(CHANNEL, AUTHOR, KEY, `<@${OTHER}>`, undefined, [], check);
    expect(calls).toEqual(['check', 'mentions']);
    expect(check).toHaveBeenCalledWith(tx);

    publish.mockClear();
    messageCreated.mockClear();
    const refusal = new Error('superseded');
    check.mockRejectedValue(refusal);
    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hello', undefined, [], check)).rejects.toBe(
      refusal,
    );
    expect(publish).not.toHaveBeenCalled();
    expect(messageCreated).not.toHaveBeenCalled();
  });

  it('queues a push for a fresh message only, never for a retry (UL-497)', async () => {
    const fresh = await setup({ create: vi.fn().mockResolvedValue({ row, created: true }) });
    await fresh.create(CHANNEL, AUTHOR, KEY, 'hello');
    expect(messageCreated).toHaveBeenCalledExactlyOnceWith(row.id);

    const retry = await setup({ create: vi.fn().mockResolvedValue({ row, created: false }) });
    await retry.create(CHANNEL, AUTHOR, KEY, 'hello');
    expect(messageCreated).not.toHaveBeenCalled();
  });

  it('throws 403 and publishes nothing when posting to an archived channel', async () => {
    const access = {
      assertCanRead: vi.fn().mockResolvedValue({ ...readableChannel, archivedAt: new Date() }),
      can: vi.fn().mockResolvedValue(false),
    };
    const create = vi.fn();
    const service = await setup({ create }, access);

    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hello')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(create).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('passes a found row through with created: false', async () => {
    const service = await setup({ create: vi.fn().mockResolvedValue({ row, created: false }) });

    const result = await service.create(CHANNEL, AUTHOR, KEY, 'edited on retry');
    expect(result.created).toBe(false);
    expect(result.message).toMatchObject({ id: row.id, seq: '7', body: 'hello' });
  });

  // UL-1051: what a scheduled message went out with is known also once it was edited or deleted.
  describe.each([
    ['as it was sent', { body: 'changed' }],
    ['edited since', { body: 'changed later', version: 2 }],
    ['deleted since', { body: '', version: 2, deletedAt: new Date() }],
  ])('a key that went out as a scheduled message, %s', (_state, change) => {
    const found = { ...row, ...change };
    const findScheduledText = vi.fn().mockResolvedValue('changed');

    it.each([
      ['before the insert', { findByKey: vi.fn().mockResolvedValue(found) }],
      ['by the insert', { create: vi.fn().mockResolvedValue({ row: found, created: false }) }],
    ])('refuses a send of another text, found %s', async (_when, repository) => {
      const service = await setup({ findScheduledText, ...repository });
      await expect(service.create(CHANNEL, AUTHOR, KEY, 'hello')).rejects.toMatchObject({
        status: 409,
        response: { code: 'message.client_msg_id_reused' },
      });
      expect(publish).not.toHaveBeenCalled();
    });

    it('gives a retry of its own text the message back', async () => {
      const service = await setup({ findScheduledText, findByKey: () => Promise.resolve(found) });
      await expect(service.create(CHANNEL, AUTHOR, KEY, 'changed')).resolves.toMatchObject({
        created: false,
        message: { id: row.id },
      });
    });
  });

  it('gives the message back when it says by now what is sent (UL-1051)', async () => {
    const service = await setup({
      findScheduledText: vi.fn().mockResolvedValue('changed'),
      findByKey: vi.fn().mockResolvedValue({ ...row, body: 'hello', version: 2 }),
    });
    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hello')).resolves.toMatchObject({
      created: false,
    });
  });

  it.each([
    [true, 1],
    [false, 0],
  ])(
    "tells the author's list when the send settled a scheduled message (%s)",
    async (settledSchedule, times) => {
      const service = await setup({
        create: vi.fn().mockResolvedValue({ row, created: true, settledSchedule }),
      });
      await service.create(CHANNEL, AUTHOR, KEY, 'hello');
      expect(publishToUser).toHaveBeenCalledTimes(times);
      if (settledSchedule) {
        expect(publishToUser).toHaveBeenCalledWith(`user:${AUTHOR}`, 'scheduled-messages:changed', {
          channelId: CHANNEL,
        });
      }
    },
  );

  it('treats an uppercase channel id in the path as the same channel', async () => {
    const service = await setup({ create: vi.fn().mockResolvedValue({ row, created: false }) });

    const result = await service.create(CHANNEL.toUpperCase(), AUTHOR, KEY, 'hello');
    expect(result).toMatchObject({ created: false, message: { id: row.id } });
  });

  it('throws 409 when the key was already used in another channel', async () => {
    const elsewhere = { ...row, channelId: '00000000-0000-7000-8000-000000000009' };
    const service = await setup({
      create: vi.fn().mockResolvedValue({ row: elsewhere, created: false }),
    });

    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hello')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('throws 404 when posting to a missing channel', async () => {
    const service = await setup({ create: vi.fn().mockResolvedValue(null) });

    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hi')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('throws 403 without touching the repository when the channel denies sending', async () => {
    const create = vi.fn();
    const service = await setup({ create }, { can: vi.fn().mockResolvedValue(false) });

    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hi')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(create).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('returns a stored retry before the send check, so an archived channel still answers it', async () => {
    const create = vi.fn();
    const can = vi.fn().mockResolvedValue(false);
    const service = await setup({ create, findByKey: vi.fn().mockResolvedValue(row) }, { can });

    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hi')).resolves.toMatchObject({
      created: false,
      message: { id: row.id },
    });
    expect(can).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('counts a new send against the per-user limit (UL-417)', async () => {
    const create = vi.fn().mockResolvedValue({ row, created: true });
    const service = await setup({ create });

    await service.create(CHANNEL, AUTHOR, KEY, 'hi');

    expect(enforce).toHaveBeenCalledWith('message.send', AUTHOR);
  });

  it('answers a stored retry without counting it, so the limit never refuses it', async () => {
    const service = await setup({ findByKey: vi.fn().mockResolvedValue(row) });
    enforce.mockRejectedValue(rateLimitedException(1_000));

    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hi')).resolves.toMatchObject({
      created: false,
    });
    expect(enforce).not.toHaveBeenCalled();
  });

  it('stores and publishes nothing over the limit', async () => {
    const create = vi.fn();
    const service = await setup({ create });
    enforce.mockRejectedValue(rateLimitedException(1_000));

    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hi')).rejects.toMatchObject({
      status: 429,
    });
    expect(create).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('a stored key from another channel is 409 before the send check', async () => {
    const can = vi.fn().mockResolvedValue(true);
    const service = await setup(
      { create: vi.fn(), findByKey: vi.fn().mockResolvedValue({ ...row, channelId: OTHER }) },
      { can },
    );

    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hi')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(can).not.toHaveBeenCalled();
  });

  it('checks read access before answering a retry', async () => {
    const findByKey = vi.fn().mockResolvedValue(row);
    const service = await setup({ findByKey });
    assertCanRead.mockRejectedValueOnce(new NotFoundException());

    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hi')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(findByKey).not.toHaveBeenCalled();
  });

  it('throws 403 when the locked in-transaction facts deny sending', async () => {
    const service = await setup({ create: vi.fn().mockResolvedValue('forbidden') });

    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hi')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes message:new to the channel readers after the repository resolves', async () => {
    let committed = false;
    const create = vi.fn(async () => {
      await Promise.resolve();
      committed = true;
      return { row, created: true };
    });
    // After setup: setup() resets the publish mock, implementation included.
    const service = await setup({ create });
    let committedAtPublish: boolean | undefined;
    publish.mockImplementation(() => {
      committedAtPublish = committed;
      return Promise.resolve();
    });

    const { message } = await service.create(CHANNEL, AUTHOR, KEY, 'hello');

    expect(committedAtPublish).toBe(true);

    expect(publish).toHaveBeenCalledExactlyOnceWith(CHANNEL, 'message:new', {
      message,
    });
  });

  it('observes message_send_latency_seconds once for a fresh send, after the emit', async () => {
    const create = vi.fn().mockResolvedValue({ row, created: true });
    const service = await setup({ create });
    let observedBeforeEmit: number | undefined;
    publish.mockImplementation(async () => {
      observedBeforeEmit = await observedSends();
    });

    await service.create(CHANNEL, AUTHOR, KEY, 'hello');

    expect(observedBeforeEmit).toBe(0);
    expect(await observedSends()).toBe(1);
  });

  it('does not observe the send latency for a retry or a refused send', async () => {
    const retry = await setup({ findByKey: vi.fn().mockResolvedValue(row) });
    await retry.create(CHANNEL, AUTHOR, KEY, 'hello');
    expect(await observedSends()).toBe(0);

    const refused = await setup({ create: vi.fn().mockResolvedValue('forbidden') });
    await expect(refused.create(CHANNEL, AUTHOR, KEY, 'hello')).rejects.toThrow(ForbiddenException);
    expect(await observedSends()).toBe(0);
  });

  it('publishes nothing for a retry (created: false)', async () => {
    const service = await setup({ create: vi.fn().mockResolvedValue({ row, created: false }) });

    await service.create(CHANNEL, AUTHOR, KEY, 'hello');
    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes nothing when the key belongs to another channel (409)', async () => {
    const elsewhere = { ...row, channelId: '00000000-0000-7000-8000-000000000009' };
    const service = await setup({
      create: vi.fn().mockResolvedValue({ row: elsewhere, created: false }),
    });

    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hi')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes nothing when the transaction fails', async () => {
    const service = await setup({ create: vi.fn().mockRejectedValue(new Error('rolled back')) });

    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hi')).rejects.toThrow('rolled back');
    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes nothing for a missing channel', async () => {
    const service = await setup({ create: vi.fn().mockResolvedValue(null) });

    await expect(service.create(CHANNEL, AUTHOR, KEY, 'hi')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(publish).not.toHaveBeenCalled();
  });

  it('lists the newest page of an existing channel, oldest first, hasMore false', async () => {
    const findLatest = vi.fn().mockResolvedValue([row]);
    const service = await setup({ findLatest });

    const result = await service.list(CHANNEL, AUTHOR, { limit: 100 });

    expect(assertCanRead).toHaveBeenCalledWith({ id: AUTHOR }, CHANNEL);
    expect(findLatest).toHaveBeenCalledWith(CHANNEL, 101);
    expect(result.messages.map((m) => m.seq)).toEqual(['7']);
    expect(result.hasMore).toBe(false);
  });

  it("attaches the reader's reaction chips from one summary query, none to a tombstone", async () => {
    const tombstone = {
      ...row,
      id: '00000000-0000-7000-8000-00000000000a',
      seq: 8n,
      deletedAt: new Date('2026-11-16T11:00:00.000Z'),
      deletedById: AUTHOR,
    };
    const plain = { ...row, id: '00000000-0000-7000-8000-00000000000b', seq: 9n };
    const findLatest = vi.fn().mockResolvedValue([row, tombstone, plain]);
    const service = await setup({ findLatest });
    summarize.mockResolvedValue(
      new Map([
        [row.id, [{ emoji: '👍', count: 2, mine: true }]],
        [tombstone.id, [{ emoji: '🎉', count: 1, mine: false }]],
      ]),
    );

    const { messages } = await service.list(CHANNEL, AUTHOR, { limit: 100 });

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(summarize).toHaveBeenCalledWith([row.id, plain.id], AUTHOR);
    expect(messages[0]?.reactions).toEqual([{ emoji: '👍', count: 2, mine: true }]);
    expect(messages[1]).not.toHaveProperty('reactions');
    expect(messages[2]).not.toHaveProperty('reactions');
  });

  describe('the messages about pull requests (UL-330)', () => {
    const REPO = '00000000-0000-7000-8000-0000000000d1';
    const message = { ...row, kind: 'GITHUB' as const, body: 'PR text' };
    const tombstone = {
      ...message,
      id: '00000000-0000-7000-8000-00000000000a',
      deletedAt: new Date('2026-11-16T11:00:00.000Z'),
      deletedById: AUTHOR,
    };
    const record = {
      projectRepoId: REPO,
      number: 12,
      title: 'Fix the login',
      url: 'https://github.com/acme/web/pull/12',
      authorLogin: 'octocat',
      state: 'OPEN' as const,
      draft: true,
      ciState: 'SUCCESS' as const,
      reviewState: null,
      _count: { reviewRequests: 1 },
    };

    async function page(allowed: boolean, rows: MessageRow[] = [message]) {
      const findPullRequests = vi.fn<MessagesRepository['findPullRequests']>((ids) =>
        Promise.resolve(new Map(ids.map((id) => [id, record]))),
      );
      const canSeeRepo = vi.fn<AccessService['canSeeRepo']>().mockResolvedValue(allowed);
      const service = await setup(
        { findLatest: vi.fn().mockResolvedValue(rows), findPullRequests },
        { canSeeRepo },
      );
      const list = () => service.list(CHANNEL, AUTHOR, { limit: 100 });
      return { list, findPullRequests, canSeeRepo };
    }

    it('carry them for who sees the repository, asked once for a page; a tombstone does not', async () => {
      const second = { ...message, id: '00000000-0000-7000-8000-00000000000b' };
      const { list, findPullRequests, canSeeRepo } = await page(true, [message, tombstone, second]);
      const { messages } = await list();
      expect(messages[0]).toMatchObject({
        body: 'PR text',
        pullRequest: { number: 12, state: 'DRAFT', ciState: 'SUCCESS', reviewRequested: 1 },
      });
      expect(messages[1]).toMatchObject({ body: '' });
      expect(messages[1]).not.toHaveProperty('pullRequest');
      expect(messages[2]).toHaveProperty('pullRequest');
      // Before and after the question, each time for the whole page.
      const ids = [message.id, second.id];
      expect(findPullRequests.mock.calls).toEqual([[ids], [ids]]);
      expect(canSeeRepo).toHaveBeenCalledExactlyOnceWith({ id: AUTHOR }, REPO);
    });

    it('carry none when the notification channel changes while the access is checked', async () => {
      const { list, findPullRequests, canSeeRepo } = await page(true);
      canSeeRepo.mockImplementation(() => {
        findPullRequests.mockResolvedValue(new Map());
        return Promise.resolve(true);
      });
      const { messages } = await list();
      expect(messages[0]).toMatchObject({ body: 'PR text' });
      expect(messages[0]).not.toHaveProperty('pullRequest');
    });

    it('carry none for who does not', async () => {
      const { list } = await page(false);
      const { messages } = await list();
      expect(messages[0]).toMatchObject({ body: 'PR text' });
      expect(messages[0]).not.toHaveProperty('pullRequest');
    });

    it('are not looked for on a page without them', async () => {
      const { list, findPullRequests, canSeeRepo } = await page(true, [row, tombstone]);
      await list();
      expect(findPullRequests).not.toHaveBeenCalled();
      expect(canSeeRepo).not.toHaveBeenCalled();
    });

    it('hide their text from a support session, and no other text', async () => {
      const { list } = await page(false, [message, tombstone, row]);
      const support = { id: 'i', adminUserId: 'a', parentSessionId: 's' };
      const { messages } = await ActorContext.run(list, support);
      expect(messages.map(({ body }) => body)).toEqual([
        'Not shown in a support session.',
        '',
        row.body,
      ]);
    });
  });

  it('newest page: one row past the limit means older ones exist and is not returned', async () => {
    const rows = [5n, 6n, 7n].map((seq) => ({
      ...row,
      id: `${row.id.slice(0, -1)}${String(seq)}`,
      seq,
    }));
    const service = await setup({ findLatest: vi.fn().mockResolvedValue(rows) });

    const result = await service.list(CHANNEL, AUTHOR, { limit: 2 });

    expect(result.messages.map((m) => m.seq)).toEqual(['6', '7']);
    expect(result.hasMore).toBe(true);
  });

  it('beforeSeq reads before it as a BigInt and trims the extra oldest row into hasMore', async () => {
    const rows = [5n, 6n, 7n].map((seq) => ({
      ...row,
      id: `${row.id.slice(0, -1)}${String(seq)}`,
      seq,
    }));
    const findBefore = vi.fn().mockResolvedValue(rows);
    const service = await setup({ findBefore });

    const result = await service.list(CHANNEL, AUTHOR, { beforeSeq: '8', limit: 2 });

    expect(findBefore).toHaveBeenCalledWith(CHANNEL, 8n, 3);
    expect(result.messages.map((m) => m.seq)).toEqual(['6', '7']);
    expect(result.hasMore).toBe(true);
  });

  it('beforeSeq with exactly limit older rows has hasMore false', async () => {
    const service = await setup({ findBefore: vi.fn().mockResolvedValue([row]) });

    const result = await service.list(CHANNEL, AUTHOR, { beforeSeq: '8', limit: 1 });

    expect(result).toMatchObject({ hasMore: false });
    expect(result.messages).toHaveLength(1);
  });

  describe('aroundSeq (UL-233)', () => {
    const rowsOf = (...seqs: bigint[]) =>
      seqs.map((seq) => ({ ...row, id: `${row.id.slice(0, -1)}${String(seq)}`, seq }));

    it('reads half the limit before the seq and the rest from it, both one row long', async () => {
      const findBefore = vi.fn().mockResolvedValue(rowsOf(17n, 18n, 19n));
      const findAfter = vi.fn().mockResolvedValue(rowsOf(20n, 21n, 22n));
      const service = await setup({ findBefore, findAfter });

      const result = await service.list(CHANNEL, AUTHOR, { aroundSeq: '20', limit: 4 });

      expect(assertCanRead).toHaveBeenCalledWith({ id: AUTHOR }, CHANNEL);
      expect(findBefore).toHaveBeenCalledWith(CHANNEL, 20n, 3);
      expect(findAfter).toHaveBeenCalledWith(CHANNEL, 19n, 3);
      expect(result.messages.map((m) => m.seq)).toEqual(['18', '19', '20', '21']);
      expect(result).toMatchObject({ hasMore: true, hasMoreAfter: true });
    });

    it('near both ends reports no more on either side', async () => {
      const service = await setup({
        findBefore: vi.fn().mockResolvedValue(rowsOf(1n)),
        findAfter: vi.fn().mockResolvedValue(rowsOf(2n, 3n)),
      });

      const result = await service.list(CHANNEL, AUTHOR, { aroundSeq: '2', limit: 4 });

      expect(result.messages.map((m) => m.seq)).toEqual(['1', '2', '3']);
      expect(result).toMatchObject({ hasMore: false, hasMoreAfter: false });
    });

    it('limit 1 still tells whether older messages exist', async () => {
      const findBefore = vi.fn().mockResolvedValue(rowsOf(4n));
      const service = await setup({
        findBefore,
        findAfter: vi.fn().mockResolvedValue(rowsOf(5n)),
      });

      const result = await service.list(CHANNEL, AUTHOR, { aroundSeq: '5', limit: 1 });

      expect(findBefore).toHaveBeenCalledWith(CHANNEL, 5n, 1);
      expect(result.messages.map((m) => m.seq)).toEqual(['5']);
      expect(result).toMatchObject({ hasMore: true, hasMoreAfter: false });
    });

    it('a channel the reader cannot see reads nothing', async () => {
      const findBefore = vi.fn();
      const findAfter = vi.fn();
      const service = await setup({ findBefore, findAfter });
      // After setup, which resets the access double.
      assertCanRead.mockRejectedValueOnce(new NotFoundException());

      await expect(
        service.list(CHANNEL, AUTHOR, { aroundSeq: '5', limit: 10 }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(findBefore).not.toHaveBeenCalled();
      expect(findAfter).not.toHaveBeenCalled();
    });
  });

  describe('aroundMessageId (UL-861)', () => {
    const TARGET = '019a8f00-0000-7000-8000-0000000000aa';

    it('reads the window around the seq of that message', async () => {
      const findInChannel = vi.fn().mockResolvedValue({ ...row, id: TARGET, seq: 20n });
      const findBefore = vi.fn().mockResolvedValue([]);
      const findAfter = vi.fn().mockResolvedValue([{ ...row, id: TARGET, seq: 20n }]);
      const service = await setup({ findInChannel, findBefore, findAfter });

      const result = await service.list(CHANNEL, AUTHOR, { aroundMessageId: TARGET, limit: 4 });

      expect(findInChannel).toHaveBeenCalledWith(CHANNEL, TARGET);
      expect(findBefore).toHaveBeenCalledWith(CHANNEL, 20n, 3);
      expect(findAfter).toHaveBeenCalledWith(CHANNEL, 19n, 3);
      expect(result.messages.map((m) => m.id)).toEqual([TARGET]);
      expect(result).toMatchObject({ hasMore: false, hasMoreAfter: false });
    });

    it('a message that is not in the channel is 404 and reads no window', async () => {
      const findBefore = vi.fn();
      const findAfter = vi.fn();
      const service = await setup({
        findInChannel: vi.fn().mockResolvedValue(null),
        findBefore,
        findAfter,
      });

      await expect(
        service.list(CHANNEL, AUTHOR, { aroundMessageId: TARGET, limit: 4 }),
      ).rejects.toMatchObject({ status: 404, response: { code: 'message.not_found' } });
      expect(findBefore).not.toHaveBeenCalled();
      expect(findAfter).not.toHaveBeenCalled();
    });

    it('a channel the reader cannot see never looks the message up', async () => {
      const findInChannel = vi.fn();
      const service = await setup({ findInChannel });
      assertCanRead.mockRejectedValueOnce(new NotFoundException());

      await expect(
        service.list(CHANNEL, AUTHOR, { aroundMessageId: TARGET, limit: 4 }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(findInChannel).not.toHaveBeenCalled();
    });
  });

  it('afterSeq reads after it as a BigInt and trims the extra row into hasMore', async () => {
    const rows = [8n, 9n, 10n].map((seq) => ({
      ...row,
      id: `${row.id.slice(0, -1)}${String(seq)}`,
      seq,
    }));
    const findAfter = vi.fn().mockResolvedValue(rows);
    const service = await setup({ findAfter });

    const result = await service.list(CHANNEL, AUTHOR, { afterSeq: '7', limit: 2 });

    expect(findAfter).toHaveBeenCalledWith(CHANNEL, 7n, 3);
    expect(result.messages.map((m) => m.seq)).toEqual(['8', '9']);
    expect(result.hasMore).toBe(true);
  });

  it('afterSeq with exactly limit rows left has hasMore false', async () => {
    const service = await setup({ findAfter: vi.fn().mockResolvedValue([row]) });

    const result = await service.list(CHANNEL, AUTHOR, { afterSeq: '6', limit: 1 });

    expect(result).toMatchObject({ hasMore: false });
    expect(result.messages).toHaveLength(1);
  });

  it.each(['create', 'list'] as const)(
    'propagates 404 for a channel the caller cannot read (%s)',
    async (method) => {
      const access = {
        assertCanRead: vi.fn().mockRejectedValue(new NotFoundException('Channel not found')),
      };
      const service = await setup({}, access);

      const call =
        method === 'create'
          ? service.create(CHANNEL, AUTHOR, KEY, 'hi')
          : service.list(CHANNEL, AUTHOR, { limit: 100 });
      await expect(call).rejects.toBeInstanceOf(NotFoundException);
      expect(publish).not.toHaveBeenCalled();
    },
  );

  describe('update', () => {
    const updatedRow: MessageRow = {
      ...row,
      body: 'edited',
      version: 2,
      editedAt: new Date('2026-11-16T12:00:00.000Z'),
    };

    it('returns the updated message when the repository reports success', async () => {
      const update = vi.fn().mockResolvedValue(updatedRow);
      const service = await setup({ update });

      await expect(service.update(CHANNEL, row.id, AUTHOR, 'edited', 1)).resolves.toEqual({
        id: row.id,
        seq: '7',
        channelId: CHANNEL,
        authorId: AUTHOR,
        clientMsgId: KEY,
        body: 'edited',
        createdAt: '2026-11-16T10:00:00.000Z',
        version: 2,
        editedAt: '2026-11-16T12:00:00.000Z',
        deletedAt: null,
        deletedByModerator: false,
      });
      expect(update).toHaveBeenCalledWith(
        CHANNEL,
        row.id,
        AUTHOR,
        'edited',
        1,
        expect.objectContaining({
          canRead: expect.any(Function) as unknown,
          canSend: expect.any(Function) as unknown,
        }),
        null,
        expect.any(Function),
      );
    });

    it('forwards the in-transaction read and send checks to the access service', async () => {
      const update = vi.fn().mockResolvedValue(updatedRow);
      const service = await setup({ update });

      await service.update(CHANNEL, row.id, AUTHOR, 'edited', 1);
      const checks = update.mock.calls[0]?.[5] as {
        canRead: (facts: unknown) => boolean;
        canSend: (facts: unknown) => boolean;
      };
      checks.canRead({});
      checks.canSend({});
      expect(canReadChannelFacts).toHaveBeenCalled();
      expect(canSendMessageFacts).toHaveBeenCalled();
    });

    it('throws 403 edit_forbidden when the readable channel denies editing (archived or no write access)', async () => {
      const update = vi.fn();
      const service = await setup(
        { update },
        {
          can: vi.fn((_user, permission: string) => Promise.resolve(permission === 'channel.read')),
        },
      );

      await expect(service.update(CHANNEL, row.id, AUTHOR, 'edited', 1)).rejects.toMatchObject({
        status: 403,
        response: { code: 'message.edit_forbidden' },
      });
      expect(update).not.toHaveBeenCalled();
    });

    it('throws 404 not_found when read access ends between assertCanRead and the send check', async () => {
      const update = vi.fn();
      const service = await setup({ update }, { can: vi.fn().mockResolvedValue(false) });

      await expect(service.update(CHANNEL, row.id, AUTHOR, 'edited', 1)).rejects.toMatchObject({
        status: 404,
        response: { code: 'message.not_found' },
      });
      expect(update).not.toHaveBeenCalled();
    });

    it('throws 404 when the repository cannot find the message', async () => {
      const update = vi.fn().mockResolvedValue('not_found');
      const service = await setup({ update });

      await expect(service.update(CHANNEL, row.id, AUTHOR, 'edited', 1)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('throws 403 when the message belongs to someone else', async () => {
      const update = vi.fn().mockResolvedValue('forbidden');
      const service = await setup({ update });

      await expect(service.update(CHANNEL, row.id, AUTHOR, 'edited', 1)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('throws 409 when the version is stale', async () => {
      const update = vi.fn().mockResolvedValue('conflict');
      const service = await setup({ update });

      await expect(service.update(CHANNEL, row.id, AUTHOR, 'edited', 1)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('propagates 404 for a channel the caller cannot read', async () => {
      const access = {
        assertCanRead: vi.fn().mockRejectedValue(new NotFoundException('Channel not found')),
      };
      const service = await setup({}, access);

      await expect(service.update(CHANNEL, row.id, AUTHOR, 'edited', 1)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(publish).not.toHaveBeenCalled();
    });

    it('publishes message:updated to the channel readers after the repository resolves', async () => {
      let committed = false;
      const update = vi.fn(async () => {
        await Promise.resolve();
        committed = true;
        return updatedRow;
      });
      const service = await setup({ update });
      let committedAtPublish: boolean | undefined;
      publish.mockImplementation(() => {
        committedAtPublish = committed;
        return Promise.resolve();
      });

      const message = await service.update(CHANNEL, row.id, AUTHOR, 'edited', 1);

      expect(committedAtPublish).toBe(true);
      expect(publish).toHaveBeenCalledExactlyOnceWith(CHANNEL, 'message:updated', { message });
    });

    it('publishes nothing when the repository cannot find the message', async () => {
      const update = vi.fn().mockResolvedValue('not_found');
      const service = await setup({ update });

      await expect(service.update(CHANNEL, row.id, AUTHOR, 'edited', 1)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(publish).not.toHaveBeenCalled();
    });

    it('publishes nothing when the message belongs to someone else', async () => {
      const update = vi.fn().mockResolvedValue('forbidden');
      const service = await setup({ update });

      await expect(service.update(CHANNEL, row.id, AUTHOR, 'edited', 1)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(publish).not.toHaveBeenCalled();
    });

    it('publishes nothing when the version is stale', async () => {
      const update = vi.fn().mockResolvedValue('conflict');
      const service = await setup({ update });

      await expect(service.update(CHANNEL, row.id, AUTHOR, 'edited', 1)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(publish).not.toHaveBeenCalled();
    });

    it('routes the update event by the stored channel id when the path spells the uuid in upper case', async () => {
      const update = vi.fn().mockResolvedValue(updatedRow);
      const service = await setup({ update });

      const message = await service.update(CHANNEL.toUpperCase(), row.id, AUTHOR, 'edited', 1);

      expect(publish).toHaveBeenCalledExactlyOnceWith(CHANNEL, 'message:updated', { message });
    });
  });

  describe('the edit limit (UL-388)', () => {
    it('counts an edit apart from the sends, and stores and publishes nothing over it', async () => {
      const update = vi.fn();
      const service = await setup({ update });
      enforce.mockRejectedValue(rateLimitedException(1_000));

      await expect(service.update(CHANNEL, row.id, AUTHOR, 'edited', 1)).rejects.toMatchObject({
        status: 429,
      });

      expect(enforce).toHaveBeenCalledExactlyOnceWith('message.edit', AUTHOR);
      expect(update).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });

    it('counts nothing for somebody who may not edit there', async () => {
      const service = await setup({}, { can: vi.fn().mockResolvedValue(false) });

      await expect(service.update(CHANNEL, row.id, AUTHOR, 'edited', 1)).rejects.toMatchObject({
        status: 404,
      });
      expect(enforce).not.toHaveBeenCalled();
    });
  });

  describe('delete', () => {
    const deletedRow: MessageRow = {
      ...row,
      body: '',
      deletedAt: new Date('2026-11-16T13:00:00.000Z'),
      deletedById: AUTHOR,
    };

    it('returns the deleted message tombstone when the repository reports success', async () => {
      const remove = vi.fn().mockResolvedValue(deletedRow);
      const service = await setup({ delete: remove });

      await expect(service.delete(CHANNEL, row.id, AUTHOR)).resolves.toEqual({
        id: row.id,
        seq: '7',
        channelId: CHANNEL,
        authorId: AUTHOR,
        clientMsgId: KEY,
        body: '',
        createdAt: '2026-11-16T10:00:00.000Z',
        version: 1,
        editedAt: null,
        deletedAt: '2026-11-16T13:00:00.000Z',
        deletedByModerator: false,
      });
      expect(remove).toHaveBeenCalledWith(
        CHANNEL,
        row.id,
        AUTHOR,
        expect.objectContaining({
          canRead: expect.any(Function) as unknown,
          canDelete: expect.any(Function) as unknown,
          canModerate: expect.any(Function) as unknown,
        }),
      );
    });

    it('marks a tombstone deleted by someone other than its author (UL-478)', async () => {
      const remove = vi.fn().mockResolvedValue({ ...deletedRow, deletedById: OTHER });
      const service = await setup({ delete: remove });

      await expect(service.delete(CHANNEL, row.id, OTHER)).resolves.toMatchObject({
        body: '',
        deletedByModerator: true,
      });
    });

    it('reports no moderator for a tombstone from before UL-478 (no deleter stored)', async () => {
      const remove = vi.fn().mockResolvedValue({ ...deletedRow, deletedById: null });
      const service = await setup({ delete: remove });

      await expect(service.delete(CHANNEL, row.id, AUTHOR)).resolves.toMatchObject({
        deletedByModerator: false,
      });
    });

    it('reports no editedAt for a tombstone of an edited message', async () => {
      const remove = vi.fn().mockResolvedValue({
        ...deletedRow,
        version: 3,
        editedAt: new Date('2026-11-16T12:00:00.000Z'),
      });
      const service = await setup({ delete: remove });

      await expect(service.delete(CHANNEL, row.id, AUTHOR)).resolves.toMatchObject({
        version: 3,
        editedAt: null,
        deletedAt: '2026-11-16T13:00:00.000Z',
      });
    });

    it('forwards the in-transaction read and send checks to the access service', async () => {
      const remove = vi.fn().mockResolvedValue(deletedRow);
      const service = await setup({ delete: remove });

      await service.delete(CHANNEL, row.id, AUTHOR);
      const checks = remove.mock.calls[0]?.[3] as {
        canRead: (facts: unknown) => boolean;
        canDelete: (facts: unknown) => boolean;
        canModerate: (facts: unknown) => boolean;
      };
      checks.canRead({});
      checks.canDelete({});
      checks.canModerate({});
      expect(canReadChannelFacts).toHaveBeenCalled();
      expect(canDeleteMessageFacts).toHaveBeenCalled();
      expect(canModerateMessageFacts).toHaveBeenCalled();
    });

    it('throws 403 delete_forbidden in an archived channel', async () => {
      const remove = vi.fn();
      const service = await setup({ delete: remove });
      assertCanRead.mockResolvedValue({
        ...readableChannel,
        archivedAt: new Date('2026-12-01T00:00:00.000Z'),
      });

      await expect(service.delete(CHANNEL, row.id, AUTHOR)).rejects.toMatchObject({
        status: 403,
        response: { code: 'message.delete_forbidden' },
      });
      expect(remove).not.toHaveBeenCalled();
    });

    it('leaves sending rights (a DM with a departed peer) to the locked delete check', async () => {
      const remove = vi.fn().mockResolvedValue(deletedRow);
      const service = await setup({ delete: remove }, { can: vi.fn().mockResolvedValue(false) });

      await expect(service.delete(CHANNEL, row.id, AUTHOR)).resolves.toMatchObject({ body: '' });
    });

    it('throws 404 when the repository cannot find the message', async () => {
      const remove = vi.fn().mockResolvedValue('not_found');
      const service = await setup({ delete: remove });

      await expect(service.delete(CHANNEL, row.id, AUTHOR)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('throws 403 when the message belongs to someone else', async () => {
      const remove = vi.fn().mockResolvedValue('forbidden');
      const service = await setup({ delete: remove });

      await expect(service.delete(CHANNEL, row.id, AUTHOR)).rejects.toMatchObject({
        status: 403,
        response: { code: 'message.delete_forbidden' },
      });
    });

    it('propagates 404 for a channel the caller cannot read', async () => {
      const access = {
        assertCanRead: vi.fn().mockRejectedValue(new NotFoundException('Channel not found')),
      };
      const service = await setup({}, access);

      await expect(service.delete(CHANNEL, row.id, AUTHOR)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(publish).not.toHaveBeenCalled();
    });

    it('publishes message:deleted to the channel readers after the repository resolves', async () => {
      let committed = false;
      const remove = vi.fn(async () => {
        await Promise.resolve();
        committed = true;
        return deletedRow;
      });
      const service = await setup({ delete: remove });
      let committedAtPublish: boolean | undefined;
      publish.mockImplementation(() => {
        committedAtPublish = committed;
        return Promise.resolve();
      });

      const message = await service.delete(CHANNEL, row.id, AUTHOR);

      expect(committedAtPublish).toBe(true);
      expect(publish).toHaveBeenCalledExactlyOnceWith(CHANNEL, 'message:deleted', { message });
    });

    it('publishes a tombstone with empty body, deletedAt, increased version and correct moderator flag', async () => {
      const remove = vi.fn().mockResolvedValue({
        ...deletedRow,
        version: 3,
        deletedById: OTHER,
      });
      const service = await setup({ delete: remove });

      const message = await service.delete(CHANNEL, row.id, OTHER);

      expect(message).toMatchObject({
        body: '',
        version: 3,
        deletedAt: '2026-11-16T13:00:00.000Z',
        deletedByModerator: true,
      });
      expect(publish).toHaveBeenCalledExactlyOnceWith(CHANNEL, 'message:deleted', { message });
    });

    it('publishes nothing when the repository cannot find the message', async () => {
      const remove = vi.fn().mockResolvedValue('not_found');
      const service = await setup({ delete: remove });

      await expect(service.delete(CHANNEL, row.id, AUTHOR)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(publish).not.toHaveBeenCalled();
    });

    it('publishes nothing when the message belongs to someone else', async () => {
      const remove = vi.fn().mockResolvedValue('forbidden');
      const service = await setup({ delete: remove });

      await expect(service.delete(CHANNEL, row.id, AUTHOR)).rejects.toMatchObject({
        status: 403,
        response: { code: 'message.delete_forbidden' },
      });
      expect(publish).not.toHaveBeenCalled();
    });

    it('routes the delete event by the stored channel id when the path spells the uuid in upper case', async () => {
      const remove = vi.fn().mockResolvedValue(deletedRow);
      const service = await setup({ delete: remove });

      const message = await service.delete(CHANNEL.toUpperCase(), row.id, AUTHOR);

      expect(publish).toHaveBeenCalledExactlyOnceWith(CHANNEL, 'message:deleted', { message });
    });
  });

  describe('threads (UL-242)', () => {
    const REPLIER = '00000000-0000-7000-8000-000000000020';

    it('a retry whose key belongs to a thread reply is 409, not the reply', async () => {
      const reply = { ...row, seq: null, parentId: OTHER, threadSeq: 1 };
      const service = await setup({ findByKey: vi.fn().mockResolvedValue(reply) });

      await expect(service.create(CHANNEL, AUTHOR, KEY, 'hello')).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('list adds the thread summary to roots with replies, one replier query per page', async () => {
      const lastReplyAt = new Date('2026-12-10T10:05:00.000Z');
      const root = { ...row, replyCount: 2, lastReplyAt };
      const plain = { ...row, id: `${row.id.slice(0, -1)}8`, seq: 8n };
      const findRecentRepliers = vi
        .fn()
        .mockResolvedValue([{ parent_id: root.id, author_id: REPLIER }]);
      const service = await setup({
        findLatest: vi.fn().mockResolvedValue([root, plain]),
        findRecentRepliers,
      });

      const result = await service.list(CHANNEL, AUTHOR, { limit: 100 });

      expect(findRecentRepliers).toHaveBeenCalledExactlyOnceWith([root.id], 3);
      expect(result.messages[0]?.thread).toEqual({
        replyCount: 2,
        lastReplyAt: lastReplyAt.toISOString(),
        recentReplierIds: [REPLIER],
      });
      expect(result.messages[1]).not.toHaveProperty('thread');
    });

    it('list skips the replier query when no message has replies', async () => {
      const findRecentRepliers = vi.fn();
      const service = await setup({
        findLatest: vi.fn().mockResolvedValue([row]),
        findRecentRepliers,
      });

      await service.list(CHANNEL, AUTHOR, { limit: 100 });

      expect(findRecentRepliers).not.toHaveBeenCalled();
    });
  });
});

// Every copy of a channel message the api sends is built by `toResponse`.
describe('the mark of a pull request message (UL-1137)', () => {
  const deleted = { deletedAt: new Date('2026-11-16T11:00:00.000Z'), body: '' };

  it.each([
    ['a live one', {}],
    ['a deleted one', deleted],
  ])('is on %s, and names no repository or pull request', (_, change) => {
    const plain = toResponse({ ...row, ...change });
    expect(toResponse({ ...row, ...change, kind: 'GITHUB' })).toEqual({
      ...plain,
      isPullRequest: true,
    });
  });

  it('is set for a support session too, whose notice in place of the text says as much', () => {
    const support = { id: 'i', adminUserId: 'a', parentSessionId: 's' };
    const seen = ActorContext.run(() => toResponse({ ...row, kind: 'GITHUB' }), support);
    expect(seen).toMatchObject({ isPullRequest: true, body: 'Not shown in a support session.' });
  });

  it.each(['USER', 'STANDUP'] as const)('is not on a %s message', (kind) => {
    expect(toResponse({ ...row, kind })).not.toHaveProperty('isPullRequest');
  });

  it('is not part of a thread reply', () => {
    const reply = { ...row, seq: null, parentId: OTHER, threadSeq: 1 };
    expect(toReplyResponse(reply)).not.toHaveProperty('isPullRequest');
  });
});

describe('forward (UL-200)', () => {
  const TARGET = '00000000-0000-7000-8000-0000000000f1';
  const ORIGIN = '00000000-0000-7000-8000-0000000000f2';
  const NOTE_KEY = '019a8f00-0000-7000-8000-0000000000f3';
  const channelOf = (id: string, type: 'PUBLIC' | 'PRIVATE' | 'DM' | 'GROUP') => ({
    ...readableChannel,
    id,
    type,
    projectId: type === 'DM' || type === 'GROUP' ? null : readableChannel.projectId,
  });
  const request = { targetChannelId: TARGET, clientMsgId: NOTE_KEY, note: 'look' };

  function accessFor(source: ReturnType<typeof channelOf>, target: ReturnType<typeof channelOf>) {
    return {
      assertCanRead: vi.fn((_user: { id: string }, id: string) =>
        Promise.resolve(id === target.id ? target : source),
      ),
    };
  }

  it('creates a copy in the target with a snapshot of the original and the note as body', async () => {
    const copy: MessageRow = {
      ...row,
      id: '00000000-0000-7000-8000-0000000000f4',
      channelId: TARGET,
      clientMsgId: NOTE_KEY,
      body: 'look',
      forwardedFromId: row.id,
      forwardedChannelId: CHANNEL,
      forwardedBody: 'hello',
      forwardedCreatedAt: row.createdAt,
    };
    const create = vi.fn().mockResolvedValue({ row: copy, created: true });
    const service = await setup(
      { create, findInChannel: vi.fn().mockResolvedValue(row) },
      accessFor(channelOf(CHANNEL, 'PUBLIC'), channelOf(TARGET, 'PUBLIC')),
    );

    const { message } = await service.forward(CHANNEL, row.id, OTHER, request);

    expect(create).toHaveBeenCalledWith(
      TARGET,
      OTHER,
      NOTE_KEY,
      'look',
      expect.any(Function),
      expect.any(Function),
      {
        fromId: row.id,
        channelId: CHANNEL,
        body: 'hello',
        createdAt: row.createdAt,
      },
      [],
    );
    expect(message.body).toBe('look');
    expect(message.forwarded).toEqual({
      messageId: row.id,
      channelId: CHANNEL,
      body: 'hello',
      createdAt: row.createdAt.toISOString(),
    });
    // The original's author is not part of the snapshot.
    expect(JSON.stringify(message.forwarded)).not.toContain(AUTHOR);
    expect(publish).toHaveBeenCalledExactlyOnceWith(TARGET, 'message:new', { message });
  });

  it('forwards a forwarded copy as its first original', async () => {
    const forwardedCopy: MessageRow = {
      ...row,
      body: 'fyi',
      forwardedFromId: '00000000-0000-7000-8000-0000000000aa',
      forwardedChannelId: ORIGIN,
      forwardedBody: 'the original',
      forwardedCreatedAt: new Date('2026-11-01T00:00:00.000Z'),
    };
    const create = vi.fn().mockResolvedValue({ row, created: true });
    const service = await setup(
      {
        create,
        findInChannel: vi.fn().mockResolvedValue(forwardedCopy),
        findChannelScope: vi
          .fn()
          .mockResolvedValue({ type: 'PUBLIC', projectId: readableChannel.projectId }),
      },
      accessFor(channelOf(CHANNEL, 'PUBLIC'), channelOf(TARGET, 'PUBLIC')),
    );

    await service.forward(CHANNEL, row.id, OTHER, request);

    expect(create).toHaveBeenCalledWith(
      TARGET,
      OTHER,
      NOTE_KEY,
      'look',
      expect.any(Function),
      expect.any(Function),
      {
        fromId: '00000000-0000-7000-8000-0000000000aa',
        channelId: ORIGIN,
        body: 'the original',
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
      },
      [],
    );
  });

  it.each([
    ['a private channel', 'PRIVATE'],
    ['a DM', 'DM'],
    ['a group', 'GROUP'],
  ] as const)('refuses to forward from %s into a public channel', async (_name, type) => {
    const create = vi.fn();
    const service = await setup(
      { create, findInChannel: vi.fn().mockResolvedValue(row) },
      accessFor(channelOf(CHANNEL, type), channelOf(TARGET, 'PUBLIC')),
    );
    await expect(service.forward(CHANNEL, row.id, OTHER, request)).rejects.toMatchObject({
      response: { code: 'message.forward_forbidden' },
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a copy whose original lives in a closed channel, even from a public one', async () => {
    const service = await setup(
      {
        create: vi.fn(),
        findInChannel: vi.fn().mockResolvedValue({
          ...row,
          forwardedFromId: '00000000-0000-7000-8000-0000000000aa',
          forwardedChannelId: ORIGIN,
          forwardedBody: 'secret',
          forwardedCreatedAt: row.createdAt,
        }),
        findChannelScope: vi
          .fn()
          .mockResolvedValue({ type: 'PRIVATE', projectId: readableChannel.projectId }),
      },
      accessFor(channelOf(CHANNEL, 'PUBLIC'), channelOf(TARGET, 'PUBLIC')),
    );
    await expect(service.forward(CHANNEL, row.id, OTHER, request)).rejects.toMatchObject({
      response: { code: 'message.forward_forbidden' },
    });
  });

  it('allows a private channel into another private channel or a DM', async () => {
    const create = vi.fn().mockResolvedValue({ row, created: true });
    const service = await setup(
      { create, findInChannel: vi.fn().mockResolvedValue(row) },
      accessFor(channelOf(CHANNEL, 'PRIVATE'), channelOf(TARGET, 'DM')),
    );
    await service.forward(CHANNEL, row.id, OTHER, request);
    expect(create).toHaveBeenCalledOnce();
  });

  it('refuses a public channel of another project: its members could not read the text', async () => {
    const create = vi.fn();
    const service = await setup(
      { create, findInChannel: vi.fn().mockResolvedValue(row) },
      accessFor(channelOf(CHANNEL, 'PUBLIC'), {
        ...channelOf(TARGET, 'PUBLIC'),
        projectId: '00000000-0000-7000-8000-0000000000dd',
      }),
    );
    await expect(service.forward(CHANNEL, row.id, OTHER, request)).rejects.toMatchObject({
      response: { code: 'message.forward_forbidden' },
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('a retry gets the stored copy back even after the original was deleted', async () => {
    const copy: MessageRow = {
      ...row,
      id: '00000000-0000-7000-8000-0000000000f5',
      channelId: TARGET,
      clientMsgId: NOTE_KEY,
      forwardedFromId: row.id,
      forwardedChannelId: CHANNEL,
      forwardedBody: 'hello',
      forwardedCreatedAt: row.createdAt,
    };
    const findInChannel = vi.fn().mockResolvedValue({ ...row, deletedAt: new Date(), body: '' });
    const service = await setup(
      { create: vi.fn(), findInChannel, findByKey: vi.fn().mockResolvedValue(copy) },
      accessFor(channelOf(CHANNEL, 'PUBLIC'), channelOf(TARGET, 'PUBLIC')),
    );

    const result = await service.forward(CHANNEL, row.id, OTHER, request);

    expect(result).toMatchObject({ created: false, message: { id: copy.id } });
    expect(findInChannel).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('answers 409 to a key already used for an ordinary message', async () => {
    const service = await setup(
      { create: vi.fn(), findByKey: vi.fn().mockResolvedValue({ ...row, channelId: TARGET }) },
      accessFor(channelOf(CHANNEL, 'PUBLIC'), channelOf(TARGET, 'PUBLIC')),
    );
    await expect(service.forward(CHANNEL, row.id, OTHER, request)).rejects.toMatchObject({
      response: { code: 'message.client_msg_id_reused' },
    });
  });

  it('refuses another workspace as the target', async () => {
    const service = await setup(
      { create: vi.fn(), findInChannel: vi.fn().mockResolvedValue(row) },
      accessFor(channelOf(CHANNEL, 'PUBLIC'), {
        ...channelOf(TARGET, 'PUBLIC'),
        workspaceId: '00000000-0000-7000-8000-0000000000ee',
      }),
    );
    await expect(service.forward(CHANNEL, row.id, OTHER, request)).rejects.toMatchObject({
      response: { code: 'message.forward_forbidden' },
    });
  });

  it.each([
    ['a missing message', null],
    ['a deleted message', { ...row, deletedAt: new Date(), body: '' }],
  ])('answers 404 for %s', async (_name, found) => {
    const create = vi.fn();
    const service = await setup(
      { create, findInChannel: vi.fn().mockResolvedValue(found) },
      accessFor(channelOf(CHANNEL, 'PUBLIC'), channelOf(TARGET, 'PUBLIC')),
    );
    await expect(service.forward(CHANNEL, row.id, OTHER, request)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('answers 404 when the source channel is not readable, before reading the message', async () => {
    const findInChannel = vi.fn();
    const service = await setup(
      { findInChannel },
      { assertCanRead: vi.fn().mockRejectedValue(new NotFoundException()) },
    );
    await expect(service.forward(CHANNEL, row.id, OTHER, request)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(findInChannel).not.toHaveBeenCalled();
  });
});

describe('MessagesService mentions (UL-234, UL-235)', () => {
  const ANN = '00000000-0000-7000-8000-0000000000a1';
  const BOB = '00000000-0000-7000-8000-0000000000b2';
  const tx = { tx: true } as never;

  async function mentionSetup(mentioned: MentionTarget[], stillReaders: string[]) {
    const create = vi.fn().mockResolvedValue({ row, created: true, mentions: mentioned });
    const filterChannelReaders = vi
      .fn<AccessService['filterChannelReaders']>()
      .mockResolvedValue(stillReaders);
    const listChannelReaders = vi.fn<AccessService['listChannelReaders']>();
    const service = await setup({ create }, { filterChannelReaders, listChannelReaders });
    return { service, create, filterChannelReaders, listChannelReaders };
  }

  /** The mention resolver the service handed to the repository's insert. */
  function resolverOf(create: ReturnType<typeof vi.fn>): MessageMentions {
    return create.mock.calls[0]![5] as MessageMentions;
  }

  it('resolves the named users, without the author, by the read rule in the transaction', async () => {
    const { service, create, filterChannelReaders, listChannelReaders } = await mentionSetup(
      [],
      [],
    );
    const body = `<@${ANN}> <@${AUTHOR.toUpperCase()}> <@${BOB}> <@${ANN}>`;

    await service.create(CHANNEL, AUTHOR, KEY, body);

    filterChannelReaders.mockResolvedValueOnce([BOB]);
    await expect(resolverOf(create)(tx)).resolves.toEqual([{ userId: BOB, kind: 'USER' }]);
    expect(filterChannelReaders).toHaveBeenCalledWith(CHANNEL, [ANN, BOB], tx);
    expect(listChannelReaders).not.toHaveBeenCalled();
  });

  it('resolves <!here> to every other reader, a named one as USER (UL-235)', async () => {
    const { service, create, listChannelReaders } = await mentionSetup([], []);

    await service.create(CHANNEL, AUTHOR, KEY, `<!here> <@${BOB}>`);

    listChannelReaders.mockResolvedValueOnce([ANN, AUTHOR, BOB]);
    await expect(resolverOf(create)(tx)).resolves.toEqual([
      { userId: ANN, kind: 'HERE' },
      { userId: BOB, kind: 'USER' },
    ]);
    expect(listChannelReaders).toHaveBeenCalledWith(CHANNEL, tx);
  });

  it('does not treat a hand-typed @here as <!here>', async () => {
    const { service, create, filterChannelReaders, listChannelReaders } = await mentionSetup(
      [],
      [],
    );

    await service.create(CHANNEL, AUTHOR, KEY, '@here look');

    filterChannelReaders.mockResolvedValueOnce([]);
    await expect(resolverOf(create)(tx)).resolves.toEqual([]);
    expect(listChannelReaders).not.toHaveBeenCalled();
  });

  it('sends mention:new after the commit, with its kind, to each mentioned reader', async () => {
    const { service, filterChannelReaders } = await mentionSetup(
      [
        { userId: ANN, kind: 'USER' },
        { userId: BOB, kind: 'HERE' },
      ],
      [BOB],
    );

    await service.create(CHANNEL, AUTHOR, KEY, `<!here> <@${ANN}>`);

    // Re-read after the commit: ANN lost access since the insert and gets nothing.
    expect(filterChannelReaders).toHaveBeenCalledWith(CHANNEL, [ANN, BOB]);
    expect(publishToUser).toHaveBeenCalledTimes(1);
    expect(publishToUser).toHaveBeenCalledWith(`user:${BOB}`, 'mention:new', {
      channelId: CHANNEL,
      messageId: row.id,
      seq: '7',
      authorId: AUTHOR,
      kind: 'HERE',
    });
  });

  it('sends nothing and reads nothing more when nobody readable was mentioned', async () => {
    const { service, filterChannelReaders } = await mentionSetup([], []);

    await service.create(CHANNEL, AUTHOR, KEY, `<@${ANN}>`);

    expect(filterChannelReaders).not.toHaveBeenCalled();
    expect(publishToUser).not.toHaveBeenCalled();
  });

  it('announces no mention for a retry', async () => {
    const create = vi.fn().mockResolvedValue({ row, created: false });
    const filterChannelReaders = vi.fn<AccessService['filterChannelReaders']>();
    const service = await setup({ create }, { filterChannelReaders });

    await service.create(CHANNEL, AUTHOR, KEY, `<@${ANN}>`);

    expect(filterChannelReaders).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(publishToUser).not.toHaveBeenCalled();
  });

  describe('on an edit (UL-235)', () => {
    const edited = { ...row, body: `<@${BOB}>`, version: 2, editedAt: new Date() };

    it('hands the repository a resolver for the new text', async () => {
      const update = vi.fn().mockResolvedValue({ ...edited, newMentions: [] });
      const filterChannelReaders = vi
        .fn<AccessService['filterChannelReaders']>()
        .mockResolvedValue([BOB]);
      const service = await setup({ update }, { filterChannelReaders });

      await service.update(CHANNEL, row.id, AUTHOR, `<@${BOB}> <@${AUTHOR}>`, 1);

      const resolve = update.mock.calls[0]![7] as MessageMentions;
      await expect(resolve(tx)).resolves.toEqual([{ userId: BOB, kind: 'USER' }]);
      expect(filterChannelReaders).toHaveBeenCalledWith(CHANNEL, [BOB], tx);
    });

    it('sends mention:new only to the newly mentioned', async () => {
      const update = vi
        .fn()
        .mockResolvedValue({ ...edited, newMentions: [{ userId: BOB, kind: 'USER' }] });
      const filterChannelReaders = vi
        .fn<AccessService['filterChannelReaders']>()
        .mockResolvedValue([BOB]);
      const service = await setup({ update }, { filterChannelReaders });

      await service.update(CHANNEL, row.id, AUTHOR, `<@${ANN}> <@${BOB}>`, 1);

      expect(filterChannelReaders).toHaveBeenCalledWith(CHANNEL, [BOB]);
      expect(publishToUser).toHaveBeenCalledTimes(1);
      expect(publishToUser).toHaveBeenCalledWith(
        `user:${BOB}`,
        'mention:new',
        expect.objectContaining({ messageId: row.id, kind: 'USER' }),
      );
    });

    it('sends no mention:new when the edit mentions nobody new', async () => {
      const update = vi.fn().mockResolvedValue({ ...edited, newMentions: [] });
      const filterChannelReaders = vi.fn<AccessService['filterChannelReaders']>();
      const service = await setup({ update }, { filterChannelReaders });

      await service.update(CHANNEL, row.id, AUTHOR, `<@${BOB}> again`, 1);

      expect(filterChannelReaders).not.toHaveBeenCalled();
      expect(publishToUser).not.toHaveBeenCalled();
    });
  });
});

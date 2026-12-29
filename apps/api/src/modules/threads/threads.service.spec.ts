import {
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  THREAD_REPLY_DELETED_EVENT,
  THREAD_REPLY_NEW_EVENT,
  THREAD_REPLY_UPDATED_EVENT,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { type MessageRow, MessagesRepository } from '../messages/messages.repository.js';
import { MessagesService } from '../messages/messages.service.js';
import { ThreadsRepository } from './threads.repository.js';
import { ThreadsService } from './threads.service.js';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const AUTHOR = '00000000-0000-7000-8000-000000000002';
const ROOT = '00000000-0000-7000-8000-000000000003';
const KEY = '019a8f00-0000-7000-8000-000000000004';

const root: MessageRow = {
  id: ROOT,
  seq: 1n,
  channelId: CHANNEL,
  authorId: AUTHOR,
  clientMsgId: '019a8f00-0000-7000-8000-000000000005',
  body: 'root',
  createdAt: new Date('2026-12-10T10:00:00.000Z'),
  editedAt: null,
  version: 1,
  deletedAt: null,
  deletedById: null,
  parentId: null,
  kind: 'USER',
  threadSeq: null,
  replyCount: 1,
  lastReplyAt: new Date('2026-12-10T10:01:00.000Z'),
  forwardedFromId: null,
  forwardedChannelId: null,
  forwardedBody: null,
  forwardedCreatedAt: null,
};

const reply: MessageRow = {
  ...root,
  id: '00000000-0000-7000-8000-000000000006',
  seq: null,
  clientMsgId: KEY,
  body: 'reply',
  createdAt: new Date('2026-12-10T10:01:00.000Z'),
  parentId: ROOT,
  threadSeq: 1,
  replyCount: 0,
  lastReplyAt: null,
};

const channel = {
  id: CHANNEL,
  type: 'PUBLIC' as const,
  workspaceId: '00000000-0000-7000-8000-000000000007',
  projectId: '00000000-0000-7000-8000-000000000008',
  name: 'channel',
  description: '',
  archivedAt: null,
};

const assertCanRead = vi.fn();
const can = vi.fn();
const findByKey = vi.fn();
const createReply = vi.fn();
const findRoot = vi.fn();
const findReplies = vi.fn();
const findRecentRepliers = vi.fn();
const update = vi.fn();
const remove = vi.fn();
const publishToChannel = vi.fn();
const enforce = vi.fn();

async function setup(): Promise<ThreadsService> {
  const moduleRef = await Test.createTestingModule({
    providers: [
      ThreadsService,
      MessagesService,
      { provide: RealtimePublisher, useValue: { publishToChannel } },
      { provide: UserRateLimits, useValue: { enforce } },
      { provide: ThreadsRepository, useValue: { createReply, findRoot, findReplies } },
      {
        provide: MessagesRepository,
        useValue: {
          findByKey,
          findRecentRepliers,
          update,
          delete: remove,
          // The root is presented like a feed message, with its files (UL-263): none here.
          findAttachments: vi.fn().mockResolvedValue([]),
        },
      },
      {
        provide: AccessService,
        useValue: {
          assertCanRead,
          can,
          canSendMessageFacts: vi.fn().mockReturnValue(true),
          canReadChannelFacts: vi.fn().mockReturnValue(true),
          canDeleteMessageFacts: vi.fn().mockReturnValue(true),
          canModerateMessageFacts: vi.fn().mockReturnValue(false),
        },
      },
    ],
  })
    // MessagesService is used only for presenting rows: its other collaborators stay unused.
    .useMocker(() => ({
      findBySourceMessages: vi.fn().mockResolvedValue([]),
      summarize: vi.fn().mockResolvedValue(new Map()),
    }))
    .compile();
  return moduleRef.get(ThreadsService);
}

beforeEach(() => {
  enforce.mockReset().mockResolvedValue(undefined);
  assertCanRead.mockReset().mockResolvedValue(channel);
  can.mockReset().mockResolvedValue(true);
  findByKey.mockReset().mockResolvedValue(null);
  createReply.mockReset();
  findRoot.mockReset().mockResolvedValue(root);
  findReplies.mockReset().mockResolvedValue([]);
  findRecentRepliers.mockReset().mockResolvedValue([{ parent_id: ROOT, author_id: AUTHOR }]);
  update.mockReset();
  remove.mockReset();
  publishToChannel.mockReset().mockResolvedValue(undefined);
});

describe('ThreadsService.reply', () => {
  it('returns the new reply with parentId and threadSeq and no channel seq', async () => {
    createReply.mockResolvedValue({ row: reply, created: true });
    const service = await setup();

    const result = await service.reply(CHANNEL, ROOT, AUTHOR, KEY, 'reply');

    expect(result.created).toBe(true);
    expect(result.reply).toMatchObject({ id: reply.id, parentId: ROOT, threadSeq: 1 });
    expect(result.reply).not.toHaveProperty('seq');
  });

  it('answers a retry with the stored reply before checking the send permission', async () => {
    findByKey.mockResolvedValue(reply);
    can.mockResolvedValue(false);
    const service = await setup();

    const result = await service.reply(CHANNEL, ROOT, AUTHOR, KEY, 'another body');

    expect(result).toMatchObject({ created: false, reply: { id: reply.id, body: 'reply' } });
    expect(createReply).not.toHaveBeenCalled();
    expect(enforce).not.toHaveBeenCalled();
  });

  it('spends the per-user send limit on a new reply and stores nothing over it', async () => {
    enforce.mockRejectedValue(new HttpException('rate_limited', 429));
    const service = await setup();

    await expect(service.reply(CHANNEL, ROOT, AUTHOR, KEY, 'reply')).rejects.toBeInstanceOf(
      HttpException,
    );
    expect(enforce).toHaveBeenCalledWith('message.send', AUTHOR);
    expect(createReply).not.toHaveBeenCalled();
  });

  it('answers a concurrent copy that lost the insert with the stored reply', async () => {
    createReply.mockResolvedValue({ row: reply, created: false });
    const service = await setup();

    await expect(service.reply(CHANNEL, ROOT, AUTHOR, KEY, 'reply')).resolves.toMatchObject({
      created: false,
    });
  });

  it.each([
    ['a channel message', { ...root, clientMsgId: KEY }],
    ['a reply under another root', { ...reply, parentId: '00000000-0000-7000-8000-000000000009' }],
    ['a reply in another channel', { ...reply, channelId: '00000000-0000-7000-8000-000000000009' }],
  ])('is 409 when the key belongs to %s', async (_, earlier) => {
    findByKey.mockResolvedValue(earlier);
    const service = await setup();

    await expect(service.reply(CHANNEL, ROOT, AUTHOR, KEY, 'reply')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('is 404 when the channel is not readable', async () => {
    assertCanRead.mockRejectedValue(new NotFoundException());
    const service = await setup();

    await expect(service.reply(CHANNEL, ROOT, AUTHOR, KEY, 'reply')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('is 403 without the send permission', async () => {
    can.mockResolvedValue(false);
    const service = await setup();

    await expect(service.reply(CHANNEL, ROOT, AUTHOR, KEY, 'reply')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(can).toHaveBeenCalledWith({ id: AUTHOR }, 'channel.message.send', { channel });
    expect(createReply).not.toHaveBeenCalled();
  });

  it.each([
    ['forbidden', ForbiddenException, 'message.send_forbidden'],
    ['missing', NotFoundException, 'channel.not_found'],
    ['root_not_found', NotFoundException, 'message.not_found'],
    ['nested', ConflictException, 'thread.nested_reply'],
  ] as const)('maps %s from the transaction', async (outcome, Exception, code) => {
    createReply.mockResolvedValue(outcome);
    const service = await setup();

    const error = await service.reply(CHANNEL, ROOT, AUTHOR, KEY, 'reply').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Exception);
    expect((error as InstanceType<typeof Exception>).getResponse()).toMatchObject({ code });
  });
});

describe('ThreadsService.list', () => {
  it('returns the root with its summary and one page of replies with hasMore', async () => {
    const second = { ...reply, id: '00000000-0000-7000-8000-00000000000a', threadSeq: 2 };
    findReplies.mockResolvedValue([reply, second]);
    const service = await setup();

    const result = await service.list(CHANNEL, ROOT, AUTHOR, { afterThreadSeq: 0, limit: 1 });

    expect(findReplies).toHaveBeenCalledWith(ROOT, 0, 2);
    expect(result.root).toMatchObject({
      id: ROOT,
      seq: '1',
      thread: { replyCount: 1, recentReplierIds: [AUTHOR] },
    });
    expect(result.replies.map((r) => r.threadSeq)).toEqual([1]);
    expect(result.hasMore).toBe(true);
  });

  it('is 404 when the root is not a channel message of this channel', async () => {
    findRoot.mockResolvedValue(null);
    const service = await setup();

    await expect(
      service.list(CHANNEL, ROOT, AUTHOR, { afterThreadSeq: 0, limit: 100 }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('is 404 when the channel is not readable, without touching the thread', async () => {
    assertCanRead.mockRejectedValue(new NotFoundException());
    const service = await setup();

    await expect(
      service.list(CHANNEL, ROOT, AUTHOR, { afterThreadSeq: 0, limit: 100 }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(findRoot).not.toHaveBeenCalled();
  });
});

describe('ThreadsService.update and delete', () => {
  it('edits a reply scoped to its root and answers with the reply shape', async () => {
    update.mockResolvedValue({ ...reply, body: 'edited', version: 2 });
    const service = await setup();

    const result = await service.update(CHANNEL, ROOT, reply.id, AUTHOR, 'edited', 1);

    expect(update).toHaveBeenCalledWith(
      CHANNEL,
      reply.id,
      AUTHOR,
      'edited',
      1,
      expect.anything(),
      ROOT,
      expect.any(Function),
    );
    expect(result).toMatchObject({ id: reply.id, parentId: ROOT, threadSeq: 1, version: 2 });
  });

  it('spends the edit limit it shares with channel messages, and stores nothing over it (UL-388)', async () => {
    enforce.mockRejectedValue(new HttpException('rate_limited', 429));
    const service = await setup();

    await expect(
      service.update(CHANNEL, ROOT, reply.id, AUTHOR, 'edited', 1),
    ).rejects.toMatchObject({ status: 429 });
    expect(enforce).toHaveBeenCalledExactlyOnceWith('message.edit', AUTHOR);
    expect(update).not.toHaveBeenCalled();

    enforce.mockClear();
    can.mockResolvedValue(false);
    await expect(
      service.update(CHANNEL, ROOT, reply.id, AUTHOR, 'edited', 1),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(enforce).not.toHaveBeenCalled();
  });

  it.each([
    ['not_found', NotFoundException],
    ['forbidden', ForbiddenException],
    ['conflict', ConflictException],
  ] as const)('maps %s from the edit', async (outcome, Exception) => {
    update.mockResolvedValue(outcome);
    const service = await setup();

    await expect(
      service.update(CHANNEL, ROOT, reply.id, AUTHOR, 'edited', 1),
    ).rejects.toBeInstanceOf(Exception);
  });

  it('refuses an edit without the send permission with 403', async () => {
    can.mockImplementation((_user, permission) => Promise.resolve(permission === 'channel.read'));
    const service = await setup();

    await expect(
      service.update(CHANNEL, ROOT, reply.id, AUTHOR, 'edited', 1),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(update).not.toHaveBeenCalled();
  });

  it('deletes a reply scoped to its root and returns the tombstone', async () => {
    remove.mockResolvedValue({ ...reply, body: '', deletedAt: new Date(), deletedById: AUTHOR });
    const service = await setup();

    const result = await service.delete(CHANNEL, ROOT, reply.id, AUTHOR);

    expect(remove).toHaveBeenCalledWith(CHANNEL, reply.id, AUTHOR, expect.anything(), ROOT);
    expect(result).toMatchObject({ id: reply.id, threadSeq: 1, body: '' });
    expect(result.deletedAt).not.toBeNull();
  });

  it('refuses to delete in an archived channel with 403', async () => {
    assertCanRead.mockResolvedValue({ ...channel, archivedAt: new Date() });
    const service = await setup();

    await expect(service.delete(CHANNEL, ROOT, reply.id, AUTHOR)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('ThreadsService events (UL-245)', () => {
  it('publishes thread:reply:new with the reply and the root summary read after the commit', async () => {
    createReply.mockResolvedValue({ row: reply, created: true });
    findRoot.mockResolvedValue({ ...root, replyCount: 2 });
    const service = await setup();

    const result = await service.reply(CHANNEL, ROOT, AUTHOR, KEY, 'reply');

    expect(findRoot).toHaveBeenCalledWith(CHANNEL, ROOT);
    expect(publishToChannel).toHaveBeenCalledTimes(1);
    expect(publishToChannel).toHaveBeenCalledWith(CHANNEL, THREAD_REPLY_NEW_EVENT, {
      reply: result.reply,
      thread: {
        replyCount: 2,
        lastReplyAt: '2026-12-10T10:01:00.000Z',
        recentReplierIds: [AUTHOR],
      },
    });
  });

  it('answers a committed reply even when reading the summary fails', async () => {
    createReply.mockResolvedValue({ row: reply, created: true });
    findRoot.mockRejectedValue(new Error('connection reset'));
    const service = await setup();

    await expect(service.reply(CHANNEL, ROOT, AUTHOR, KEY, 'reply')).resolves.toMatchObject({
      created: true,
    });
    expect(publishToChannel).not.toHaveBeenCalled();
  });

  it('publishes nothing for a retry, a lost race or a refusal', async () => {
    findByKey.mockResolvedValueOnce(reply);
    const service = await setup();
    await service.reply(CHANNEL, ROOT, AUTHOR, KEY, 'reply');

    createReply.mockResolvedValueOnce({ row: reply, created: false });
    await service.reply(CHANNEL, ROOT, AUTHOR, KEY, 'reply');

    createReply.mockResolvedValueOnce('nested');
    await service.reply(CHANNEL, ROOT, AUTHOR, KEY, 'reply').catch(() => undefined);

    expect(publishToChannel).not.toHaveBeenCalled();
  });

  it('publishes thread:reply:updated with the edited reply', async () => {
    update.mockResolvedValue({ ...reply, body: 'edited', version: 2 });
    const service = await setup();

    const result = await service.update(CHANNEL, ROOT, reply.id, AUTHOR, 'edited', 1);

    expect(publishToChannel).toHaveBeenCalledWith(CHANNEL, THREAD_REPLY_UPDATED_EVENT, {
      reply: result,
    });
  });

  it('publishes thread:reply:deleted with the tombstone', async () => {
    remove.mockResolvedValue({ ...reply, body: '', deletedAt: new Date(), deletedById: AUTHOR });
    const service = await setup();

    const result = await service.delete(CHANNEL, ROOT, reply.id, AUTHOR);

    expect(publishToChannel).toHaveBeenCalledWith(CHANNEL, THREAD_REPLY_DELETED_EVENT, {
      reply: result,
    });
  });

  it('publishes nothing when an edit is refused', async () => {
    update.mockResolvedValue('conflict');
    const service = await setup();

    await service.update(CHANNEL, ROOT, reply.id, AUTHOR, 'edited', 1).catch(() => undefined);

    expect(publishToChannel).not.toHaveBeenCalled();
  });
});

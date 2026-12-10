import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../core/access/access.service.js';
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
  threadSeq: null,
  replyCount: 1,
  lastReplyAt: new Date('2026-12-10T10:01:00.000Z'),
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

async function setup(): Promise<ThreadsService> {
  const moduleRef = await Test.createTestingModule({
    providers: [
      ThreadsService,
      MessagesService,
      { provide: ThreadsRepository, useValue: { createReply, findRoot, findReplies } },
      { provide: MessagesRepository, useValue: { findByKey, findRecentRepliers } },
      {
        provide: AccessService,
        useValue: { assertCanRead, can, canSendMessageFacts: vi.fn().mockReturnValue(true) },
      },
    ],
  })
    // MessagesService is used only for presenting rows: its other collaborators stay unused.
    .useMocker(() => ({ findBySourceMessages: vi.fn().mockResolvedValue([]) }))
    .compile();
  return moduleRef.get(ThreadsService);
}

beforeEach(() => {
  assertCanRead.mockReset().mockResolvedValue(channel);
  can.mockReset().mockResolvedValue(true);
  findByKey.mockReset().mockResolvedValue(null);
  createReply.mockReset();
  findRoot.mockReset().mockResolvedValue(root);
  findReplies.mockReset().mockResolvedValue([]);
  findRecentRepliers.mockReset().mockResolvedValue([{ parent_id: ROOT, author_id: AUTHOR }]);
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

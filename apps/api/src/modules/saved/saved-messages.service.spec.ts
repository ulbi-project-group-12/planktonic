import { NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { SavedMessageRow, SavedMessagesRepository } from './saved-messages.repository.js';
import { SavedMessagesService } from './saved-messages.service.js';

const USER = '00000000-0000-7000-8000-000000000002';
const CHANNEL = '00000000-0000-7000-8000-000000000001';
const MESSAGE = '00000000-0000-7000-8000-000000000003';
const WORKSPACE = '00000000-0000-7000-8000-000000000005';

function savedRow(messageId: string, savedAt: string, deleted = false): SavedMessageRow {
  return {
    createdAt: new Date(savedAt),
    message: {
      id: messageId,
      seq: 7n,
      channelId: CHANNEL,
      authorId: USER,
      clientMsgId: '019a8f00-0000-7000-8000-000000000004',
      body: deleted ? 'should never leak' : 'hello',
      createdAt: new Date('2026-12-01T10:00:00.000Z'),
      editedAt: null,
      deletedAt: deleted ? new Date('2026-12-02T10:00:00.000Z') : null,
      deletedById: deleted ? USER : null,
      version: deleted ? 2 : 1,
      parentId: null,
      threadSeq: null,
      replyCount: 0,
      lastReplyAt: null,
      kind: 'USER',
      forwardedFromId: null,
      forwardedChannelId: null,
      forwardedBody: null,
      forwardedCreatedAt: null,
      channel: { id: CHANNEL, type: 'PUBLIC', name: 'general', project: { key: 'WEB' } },
    },
  };
}

function setup(
  repository: Partial<SavedMessagesRepository> = {},
  access: Partial<AccessService> = {},
) {
  const repo = {
    findWorkspaceBySlug: vi.fn().mockResolvedValue({ id: WORKSPACE }),
    findMessageInChannel: vi.fn().mockResolvedValue({ id: MESSAGE, deletedAt: null }),
    save: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    listIdsInChannel: vi.fn().mockResolvedValue([MESSAGE]),
    list: vi.fn().mockResolvedValue([]),
    ...repository,
  };
  const acc = {
    assertCanRead: vi.fn().mockResolvedValue({ id: CHANNEL }),
    getWorkspaceRole: vi.fn().mockResolvedValue('MEMBER'),
    listReadableChannelIds: vi.fn().mockResolvedValue([CHANNEL]),
    ...access,
  };
  const service = new SavedMessagesService(
    repo as unknown as SavedMessagesRepository,
    acc as unknown as AccessService,
  );
  return { service, repo, acc };
}

describe('SavedMessagesService (UL-250)', () => {
  it('saves a message of a readable channel', async () => {
    const { service, repo, acc } = setup();
    await service.save(CHANNEL, MESSAGE.toUpperCase(), USER);
    expect(acc.assertCanRead).toHaveBeenCalledWith({ id: USER }, CHANNEL);
    expect(repo.findMessageInChannel).toHaveBeenCalledWith(CHANNEL, MESSAGE);
    expect(repo.save).toHaveBeenCalledWith(USER, MESSAGE);
  });

  it('refuses a channel the user cannot read, as not found', async () => {
    const { service, repo } = setup(
      {},
      { assertCanRead: vi.fn().mockRejectedValue(new NotFoundException()) },
    );
    await expect(service.save(CHANNEL, MESSAGE, USER)).rejects.toBeInstanceOf(NotFoundException);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it.each([
    ['a message not in the channel', null],
    ['a deleted message', { id: MESSAGE, deletedAt: new Date() }],
  ])('refuses %s with 404', async (_name, found) => {
    const { service, repo } = setup({ findMessageInChannel: vi.fn().mockResolvedValue(found) });
    await expect(service.save(CHANNEL, MESSAGE, USER)).rejects.toMatchObject({
      response: { code: 'message.not_found' },
    });
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('removes only the caller’s row, without an access check', async () => {
    const { service, repo, acc } = setup();
    await service.remove(CHANNEL, MESSAGE, USER);
    expect(repo.remove).toHaveBeenCalledWith(USER, CHANNEL, MESSAGE);
    expect(acc.assertCanRead).not.toHaveBeenCalled();
  });

  it('lists only within the channels readable now, newest first, with a cursor', async () => {
    const rows = [
      savedRow('00000000-0000-7000-8000-00000000000c', '2026-12-10T12:00:00.000Z'),
      savedRow('00000000-0000-7000-8000-00000000000b', '2026-12-10T11:00:00.000Z', true),
      savedRow('00000000-0000-7000-8000-00000000000a', '2026-12-10T10:00:00.000Z'),
    ];
    const { service, repo } = setup({ list: vi.fn().mockResolvedValue(rows) });

    const page = await service.list('team', USER, { limit: 2 });

    expect(repo.list).toHaveBeenCalledWith(USER, [CHANNEL], 3, undefined);
    expect(page.items.map((item) => item.message.id)).toEqual([
      '00000000-0000-7000-8000-00000000000c',
      '00000000-0000-7000-8000-00000000000b',
    ]);
    expect(page.items[0]?.channel).toEqual({
      id: CHANNEL,
      type: 'PUBLIC',
      name: 'general',
      projectKey: 'WEB',
    });
    // The tombstone carries no text.
    expect(page.items[1]?.message.body).toBe('');
    expect(page.items[1]?.message.deletedAt).not.toBeNull();
    expect(page.nextCursor).toBe('2026-12-10T11:00:00.000Z_00000000-0000-7000-8000-00000000000b');

    await service.list('team', USER, { limit: 2, cursor: page.nextCursor ?? undefined });
    expect(repo.list).toHaveBeenLastCalledWith(USER, [CHANNEL], 3, {
      savedAt: new Date('2026-12-10T11:00:00.000Z'),
      messageId: '00000000-0000-7000-8000-00000000000b',
    });
  });

  it('answers the last page with no cursor, and an empty list without readable channels', async () => {
    const { service } = setup({ list: vi.fn().mockResolvedValue([]) });
    await expect(service.list('team', USER, { limit: 50 })).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
    const none = setup({}, { listReadableChannelIds: vi.fn().mockResolvedValue([]) });
    await expect(none.service.list('team', USER, { limit: 50 })).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
    expect(none.repo.list).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown workspace', { findWorkspaceBySlug: vi.fn().mockResolvedValue(null) }, {}],
    ['a workspace the user is not in', {}, { getWorkspaceRole: vi.fn().mockResolvedValue(null) }],
  ])('answers 404 for %s', async (_name, repository, access) => {
    const { service } = setup(repository, access);
    await expect(service.list('team', USER, { limit: 50 })).rejects.toMatchObject({
      response: { code: 'workspace.not_found' },
    });
  });
});

import { describe, expect, it, vi } from 'vitest';
import { MY_MENTION_EXCERPT_LENGTH } from '@app/contracts';
import type { AccessService } from '../../core/access/access.service.js';
import type { MentionRow, MentionsRepository } from './mentions.repository.js';
import { MentionsService } from './mentions.service.js';

const USER = '00000000-0000-7000-8000-000000000002';
const AUTHOR = '00000000-0000-7000-8000-000000000003';
const CHANNEL = '00000000-0000-7000-8000-000000000001';
const MESSAGE = '00000000-0000-7000-8000-000000000004';
const WORKSPACE = '00000000-0000-7000-8000-000000000005';
const NEWER = '00000000-0000-7000-8000-00000000000c';
const OLDER = '00000000-0000-7000-8000-00000000000b';
const AT = '2026-12-10T12:00:00.000Z';

function row(id: string, message: Partial<MentionRow['message']> = {}): MentionRow {
  return {
    id,
    kind: 'USER',
    createdAt: new Date(AT),
    message: {
      id: MESSAGE,
      seq: 7n,
      parentId: null,
      body: 'hello',
      bodyText: 'hello',
      author: { id: AUTHOR, name: 'Ann' },
      ...message,
    },
    channel: { id: CHANNEL, name: 'general', type: 'PUBLIC' },
  };
}

function setup({
  rows = [],
  workspace = { id: WORKSPACE },
  role = 'MEMBER',
  readable = [CHANNEL],
  names = new Map<string, string>(),
}: {
  rows?: MentionRow[];
  workspace?: { id: string } | null;
  role?: string | null;
  readable?: string[];
  names?: Map<string, string>;
} = {}) {
  const listInChannels = vi.fn().mockResolvedValue(rows);
  const findMentionNames = vi.fn().mockResolvedValue(names);
  const listReadableChannelIds = vi.fn().mockResolvedValue(readable);
  const service = new MentionsService(
    {
      findWorkspaceBySlug: vi.fn().mockResolvedValue(workspace),
      listInChannels,
      findMentionNames,
    } as unknown as MentionsRepository,
    {
      getWorkspaceRole: vi.fn().mockResolvedValue(role),
      listReadableChannelIds,
    } as unknown as AccessService,
  );
  return { service, listInChannels, listReadableChannelIds, findMentionNames };
}

describe('MentionsService (UL-311)', () => {
  it('asks for the readable channels on every request and queries only those', async () => {
    const { service, listInChannels, listReadableChannelIds } = setup();
    await service.listMine('team', USER, { limit: 2 });
    await service.listMine('team', USER, { limit: 2 });
    expect(listReadableChannelIds).toHaveBeenCalledTimes(2);
    expect(listReadableChannelIds).toHaveBeenCalledWith({ id: USER }, WORKSPACE);
    expect(listInChannels).toHaveBeenLastCalledWith(USER, [CHANNEL], 3, undefined);
  });

  it('gives a cursor only when there is one more mention, and reads on from it', async () => {
    const { service, listInChannels } = setup({ rows: [row(NEWER), row(OLDER)] });
    const page = await service.listMine('team', USER, { limit: 1 });
    expect(page.items.map(({ id }) => id)).toEqual([NEWER]);
    expect(page.nextCursor).toBe(`${AT}_${NEWER}`);

    await service.listMine('team', USER, { limit: 1, cursor: page.nextCursor! });
    expect(listInChannels).toHaveBeenLastCalledWith(USER, [CHANNEL], 2, {
      createdAt: new Date(AT),
      id: NEWER,
    });
    const full = await service.listMine('team', USER, { limit: 2 });
    expect(full.items).toHaveLength(2);
    expect(full.nextCursor).toBeNull();
  });

  it('cuts the text between characters, never inside an emoji', async () => {
    const { service } = setup({
      rows: [row(NEWER, { bodyText: '🙂'.repeat(MY_MENTION_EXCERPT_LENGTH + 5) })],
    });
    const page = await service.listMine('team', USER, { limit: 1 });
    expect(page.items[0]?.message.excerpt).toBe('🙂'.repeat(MY_MENTION_EXCERPT_LENGTH));
  });

  it('names the people of the page in one query, and cuts the excerpt after that', async () => {
    const ann = '0193a6f2-7c1e-7d4b-9a2f-3e5c8b1d0f42';
    const body = `<@${ann}> ${'x'.repeat(MY_MENTION_EXCERPT_LENGTH)}`;
    const name = 'N'.repeat(60);
    const { service, findMentionNames } = setup({
      rows: [row(NEWER, { body }), row(OLDER, { body: 'beyond the page' })],
      names: new Map([[ann, name]]),
    });
    const page = await service.listMine('team', USER, { limit: 1 });
    expect(findMentionNames).toHaveBeenCalledExactlyOnceWith(WORKSPACE, [body]);
    const excerpt = page.items[0]!.message.excerpt;
    expect(excerpt).toBe(`@${name} ${'x'.repeat(MY_MENTION_EXCERPT_LENGTH)}`.slice(0, 140));
    expect(Array.from(excerpt)).toHaveLength(MY_MENTION_EXCERPT_LENGTH);
  });

  it('describes a thread reply by its root, without a channel number', async () => {
    const { service } = setup({ rows: [row(NEWER, { seq: null, parentId: OLDER })] });
    const page = await service.listMine('team', USER, { limit: 1 });
    expect(page.items[0]?.message).toMatchObject({ seq: null, threadRootId: OLDER });
  });

  it('answers an empty page without a query when no channel is readable', async () => {
    const { service, listInChannels } = setup({ readable: [] });
    await expect(service.listMine('team', USER, { limit: 30 })).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
    expect(listInChannels).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown workspace', { workspace: null }],
    ['a workspace the user is not in', { role: null }],
  ])('answers 404 for %s', async (_name, options) => {
    const { service, listInChannels } = setup({ ...options, rows: [row(NEWER)] });
    await expect(service.listMine('team', USER, { limit: 30 })).rejects.toMatchObject({
      response: { code: 'workspace.not_found' },
    });
    expect(listInChannels).not.toHaveBeenCalled();
  });
});

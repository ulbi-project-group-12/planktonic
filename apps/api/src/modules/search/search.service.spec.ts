import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SearchCursor, SearchMessagesQuerySchema } from '@app/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../core/access/access.service.js';
import {
  HIGHLIGHT_START,
  HIGHLIGHT_STOP,
  type MessageHitRow,
  SearchRepository,
} from './search.repository.js';
import { SearchService } from './search.service.js';

const USER = '00000000-0000-7000-8000-000000000001';
const WORKSPACE = '00000000-0000-7000-8000-000000000002';
const CHANNEL = '00000000-0000-7000-8000-000000000003';

function hitRow(index: number, rank: number): MessageHitRow {
  return {
    id: `00000000-0000-7000-8000-00000000010${String(index)}`,
    seq: BigInt(index),
    channel_id: CHANNEL,
    channel_name: 'general',
    channel_type: 'PUBLIC',
    project_key: 'WEB',
    author_id: USER,
    author_name: 'Ann',
    body_text: `deploy ${String(index)}`,
    created_at: new Date('2026-12-10T10:00:00.000Z'),
    edited_at: null,
    rank,
    headline: `${HIGHLIGHT_START}deploy${HIGHLIGHT_STOP} ${String(index)}`,
  };
}

const findWorkspaceBySlug = vi.fn<SearchRepository['findWorkspaceBySlug']>();
const searchMessages = vi.fn<SearchRepository['searchMessages']>();
const searchMessagesBySimilarity = vi.fn<SearchRepository['searchMessagesBySimilarity']>();
const getWorkspaceRole = vi.fn<AccessService['getWorkspaceRole']>();
const listReadableChannelIds = vi.fn<AccessService['listReadableChannelIds']>();

let service: SearchService;

beforeEach(async () => {
  findWorkspaceBySlug.mockReset().mockResolvedValue({ id: WORKSPACE });
  searchMessages.mockReset().mockResolvedValue([]);
  searchMessagesBySimilarity.mockReset().mockResolvedValue([]);
  getWorkspaceRole.mockReset().mockResolvedValue('MEMBER');
  listReadableChannelIds.mockReset().mockResolvedValue([CHANNEL]);
  const moduleRef = await Test.createTestingModule({
    providers: [
      SearchService,
      {
        provide: SearchRepository,
        useValue: { findWorkspaceBySlug, searchMessages, searchMessagesBySimilarity },
      },
      { provide: AccessService, useValue: { getWorkspaceRole, listReadableChannelIds } },
    ],
  }).compile();
  service = moduleRef.get(SearchService);
});

const query = (input: Record<string, string>) => SearchMessagesQuerySchema.parse(input);

describe('SearchService.searchMessages', () => {
  it('searches only the channels the caller may read in the workspace', async () => {
    await service.searchMessages('dev', USER, query({ q: 'deploy' }));
    expect(listReadableChannelIds).toHaveBeenCalledWith({ id: USER }, WORKSPACE, undefined);
    expect(searchMessages).toHaveBeenCalledWith({
      readableChannelIds: [CHANNEL],
      text: 'deploy',
      after: null,
      take: 21,
    });
  });

  it.each([
    ['an unknown workspace', null, 'MEMBER' as const],
    ['a workspace the caller is not in', { id: WORKSPACE }, null],
  ])('answers 404 for %s and searches nothing', async (_, workspace, role) => {
    findWorkspaceBySlug.mockResolvedValue(workspace);
    getWorkspaceRole.mockResolvedValue(role);
    await expect(service.searchMessages('dev', USER, query({ q: 'x' }))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(searchMessages).not.toHaveBeenCalled();
  });

  it('maps rows to hits and gives no cursor on the last page', async () => {
    searchMessages.mockResolvedValue([hitRow(1, 0.5)]);
    await expect(service.searchMessages('dev', USER, query({ q: 'deploy' }))).resolves.toEqual({
      items: [
        {
          id: hitRow(1, 0.5).id,
          seq: '1',
          channel: { id: CHANNEL, name: 'general', type: 'PUBLIC', projectKey: 'WEB' },
          author: { id: USER, name: 'Ann' },
          createdAt: '2026-12-10T10:00:00.000Z',
          editedAt: null,
          text: 'deploy 1',
          fragments: [
            { text: 'deploy', match: true },
            { text: ' 1', match: false },
          ],
        },
      ],
      nextCursor: null,
      approximate: false,
    });
  });

  it('shows the whole text without highlight when a row has no headline (UL-365)', async () => {
    searchMessages.mockResolvedValue([{ ...hitRow(1, 0.5), headline: null }]);
    const page = await service.searchMessages('dev', USER, query({ q: 'deploy' }));
    expect(page.items[0]?.fragments).toEqual([{ text: 'deploy 1', match: false }]);
  });

  it('cuts the extra row and points the cursor at the last hit of the page', async () => {
    searchMessages.mockResolvedValue([hitRow(1, 0.5), hitRow(2, 0.25), hitRow(3, 0.1)]);
    const page = await service.searchMessages('dev', USER, query({ q: 'deploy', limit: '2' }));
    expect(page.items.map((hit) => hit.seq)).toEqual(['1', '2']);
    expect(SearchCursor.parse(page.nextCursor)).toEqual({
      mode: 'fts',
      rank: 0.25,
      id: hitRow(2, 0.25).id,
    });
  });

  it('continues after the cursor it was given', async () => {
    const cursor = `0.25~${hitRow(2, 0.25).id}`;
    await service.searchMessages('dev', USER, query({ q: 'deploy', cursor }));
    expect(searchMessages).toHaveBeenCalledWith(
      expect.objectContaining({ after: { rank: 0.25, id: hitRow(2, 0.25).id } }),
    );
  });

  describe('trigram fallback (UL-367)', () => {
    it('runs when full-text search finds nothing, with the same readable channels', async () => {
      searchMessagesBySimilarity.mockResolvedValue([hitRow(1, 0.7)]);
      const page = await service.searchMessages('dev', USER, query({ q: 'деплй' }));
      expect(searchMessagesBySimilarity).toHaveBeenCalledWith({
        readableChannelIds: [CHANNEL],
        text: 'деплй',
        after: null,
        take: 21,
      });
      expect(page.approximate).toBe(true);
      expect(page.items.map((hit) => hit.id)).toEqual([hitRow(1, 0.7).id]);
    });

    it('does not run when full-text search found something', async () => {
      searchMessages.mockResolvedValue([hitRow(1, 0.5)]);
      const page = await service.searchMessages('dev', USER, query({ q: 'deploy' }));
      expect(searchMessagesBySimilarity).not.toHaveBeenCalled();
      expect(page.approximate).toBe(false);
    });

    it.each(['ab', 'a b', '!!!', '"x"'])(
      'does not run for %j: too short for trigrams',
      async (q) => {
        const page = await service.searchMessages('dev', USER, query({ q }));
        expect(searchMessagesBySimilarity).not.toHaveBeenCalled();
        expect(page).toEqual({ items: [], nextCursor: null, approximate: false });
      },
    );

    it('marks its cursor and stays in the fallback on the next pages', async () => {
      searchMessagesBySimilarity.mockResolvedValue([
        hitRow(1, 0.9),
        hitRow(2, 0.8),
        hitRow(3, 0.7),
      ]);
      const first = await service.searchMessages('dev', USER, query({ q: 'deplo', limit: '2' }));
      expect(SearchCursor.parse(first.nextCursor)).toEqual({
        mode: 'trigram',
        rank: 0.8,
        id: hitRow(2, 0.8).id,
      });

      searchMessages.mockClear();
      searchMessagesBySimilarity.mockResolvedValue([hitRow(3, 0.7)]);
      const second = await service.searchMessages(
        'dev',
        USER,
        query({ q: 'deplo', limit: '2', cursor: first.nextCursor! }),
      );
      expect(searchMessages).not.toHaveBeenCalled();
      expect(searchMessagesBySimilarity).toHaveBeenLastCalledWith(
        expect.objectContaining({ after: { rank: 0.8, id: hitRow(2, 0.8).id } }),
      );
      expect(second).toMatchObject({ nextCursor: null, approximate: true });
    });

    it('answers an empty page to a forged fallback cursor with a query without trigrams', async () => {
      const cursor = `t:0.5~${hitRow(2, 0.5).id}`;
      const page = await service.searchMessages('dev', USER, query({ q: '!!!', cursor }));
      expect(searchMessagesBySimilarity).not.toHaveBeenCalled();
      expect(page).toEqual({ items: [], nextCursor: null, approximate: true });
    });

    it('does not switch to the fallback on a later full-text page', async () => {
      const cursor = `0.25~${hitRow(2, 0.25).id}`;
      const page = await service.searchMessages('dev', USER, query({ q: 'deploy', cursor }));
      expect(searchMessagesBySimilarity).not.toHaveBeenCalled();
      expect(page.approximate).toBe(false);
    });
  });

  describe('filters (UL-364)', () => {
    const OTHER = '00000000-0000-7000-8000-000000000004';
    const FOREIGN = '00000000-0000-7000-8000-000000000005';
    const PROJECT = '00000000-0000-7000-8000-000000000006';

    it('narrows the readable channels to the project', async () => {
      await service.searchMessages('dev', USER, query({ q: 'x', projectId: PROJECT }));
      expect(listReadableChannelIds).toHaveBeenCalledWith({ id: USER }, WORKSPACE, PROJECT);
    });

    it('intersects requested channels with the readable ones: a foreign id drops out', async () => {
      listReadableChannelIds.mockResolvedValue([CHANNEL, OTHER]);
      await service.searchMessages('dev', USER, {
        ...query({ q: 'x' }),
        channelIds: [CHANNEL.toUpperCase(), FOREIGN],
      });
      expect(searchMessages).toHaveBeenCalledWith(
        expect.objectContaining({ readableChannelIds: [CHANNEL] }),
      );
    });

    it('answers an empty page, not an error, when only foreign channels are requested', async () => {
      await expect(
        service.searchMessages('dev', USER, { ...query({ q: 'x' }), channelIds: [FOREIGN] }),
      ).resolves.toEqual({ items: [], nextCursor: null, approximate: false });
      expect(searchMessages).toHaveBeenCalledWith(
        expect.objectContaining({ readableChannelIds: [] }),
      );
    });

    it('passes the author and the date interval to both branches', async () => {
      await service.searchMessages(
        'dev',
        USER,
        query({
          q: 'deplo',
          authorId: OTHER,
          from: '2026-03-01T00:00:00+03:00',
          to: '2026-03-06T00:00:00+03:00',
        }),
      );
      const filters = {
        authorId: OTHER,
        from: new Date('2026-02-28T21:00:00.000Z'),
        to: new Date('2026-03-05T21:00:00.000Z'),
      };
      expect(searchMessages).toHaveBeenCalledWith(expect.objectContaining(filters));
      expect(searchMessagesBySimilarity).toHaveBeenCalledWith(expect.objectContaining(filters));
    });
  });
});

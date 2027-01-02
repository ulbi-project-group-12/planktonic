import { HttpException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SearchCursor, SearchMessagesQuerySchema } from '@app/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../core/access/access.service.js';
import { ActorContext } from '../../core/access/actor-context.js';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { SEARCH_LIMITS_TOKEN, type SearchLimits } from '../../core/prisma/search-limits.js';
import { SearchBudget, SearchBusyError, SearchTimeoutError } from './search-budget.js';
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
    parent_id: null,
    channel_id: CHANNEL,
    channel_name: 'general',
    channel_type: 'PUBLIC',
    project_key: 'WEB',
    author_id: USER,
    author_name: 'Ann',
    body: `deploy ${String(index)}`,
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
const findMentionNames = vi.fn<SearchRepository['findMentionNames']>();
const headlines = vi.fn<SearchRepository['headlines']>();
const getWorkspaceRole = vi.fn<AccessService['getWorkspaceRole']>();
const listReadableChannelIds = vi.fn<AccessService['listReadableChannelIds']>();

/** Any budget; its sharing is tested on its own. */
const BUDGET = expect.any(SearchBudget) as SearchBudget;
const LIMITS: SearchLimits = { budgetMs: 3000, minStepMs: 500, poolSize: 3, poolWaitMs: 1000 };

let service: SearchService;
let metrics: MetricsService;

beforeEach(async () => {
  findWorkspaceBySlug.mockReset().mockResolvedValue({ id: WORKSPACE });
  searchMessages.mockReset().mockResolvedValue([]);
  searchMessagesBySimilarity.mockReset().mockResolvedValue([]);
  findMentionNames.mockReset().mockResolvedValue(new Map());
  headlines.mockReset().mockResolvedValue(new Map());
  getWorkspaceRole.mockReset().mockResolvedValue('MEMBER');
  listReadableChannelIds.mockReset().mockResolvedValue([CHANNEL]);
  const moduleRef = await Test.createTestingModule({
    providers: [
      SearchService,
      {
        provide: SearchRepository,
        useValue: {
          findWorkspaceBySlug,
          searchMessages,
          searchMessagesBySimilarity,
          findMentionNames,
          headlines,
        },
      },
      { provide: AccessService, useValue: { getWorkspaceRole, listReadableChannelIds } },
      MetricsService,
      { provide: SEARCH_LIMITS_TOKEN, useValue: LIMITS },
    ],
  }).compile();
  service = moduleRef.get(SearchService);
  metrics = moduleRef.get(MetricsService);
});

const query = (input: Record<string, string>) => SearchMessagesQuerySchema.parse(input);

describe('SearchService.searchMessages', () => {
  it('searches only the channels the caller may read in the workspace', async () => {
    await service.searchMessages('dev', USER, query({ q: 'deploy' }));
    expect(listReadableChannelIds).toHaveBeenCalledWith({ id: USER }, WORKSPACE, undefined);
    expect(searchMessages).toHaveBeenCalledWith(
      {
        readableChannelIds: [CHANNEL],
        text: 'deploy',
        replies: false,
        withoutPullRequests: false,
        after: null,
        take: 21,
      },
      BUDGET,
    );
  });

  it('finds no pull request messages for a support session (UL-330)', async () => {
    const support = { id: 'i', adminUserId: 'a', parentSessionId: 's' };
    await ActorContext.run(
      () => service.searchMessages('dev', USER, query({ q: 'deploy' })),
      support,
    );
    // The full-text search and, as it found nothing, the search by similarity.
    for (const search of [searchMessages, searchMessagesBySimilarity]) {
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({ withoutPullRequests: true }),
        BUDGET,
      );
    }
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
          threadRootId: null,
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

  it('asks both branches for replies only when the client does (UL-916)', async () => {
    await service.searchMessages('dev', USER, query({ q: 'deploy', replies: 'true' }));
    for (const search of [searchMessages, searchMessagesBySimilarity]) {
      expect(search).toHaveBeenCalledWith(expect.objectContaining({ replies: true }), BUDGET);
    }
  });

  it('gives a reply no seq and the root of its thread (UL-916)', async () => {
    const root = hitRow(9, 0).id;
    searchMessages.mockResolvedValue([{ ...hitRow(1, 0.5), seq: null, parent_id: root }]);
    const page = await service.searchMessages('dev', USER, query({ q: 'deploy', replies: 'true' }));
    expect(page.items[0]).toMatchObject({ seq: null, threadRootId: root });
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
      BUDGET,
    );
  });

  describe('trigram fallback (UL-367)', () => {
    it('runs when full-text search finds nothing, with the same readable channels', async () => {
      searchMessagesBySimilarity.mockResolvedValue([hitRow(1, 0.7)]);
      const page = await service.searchMessages('dev', USER, query({ q: 'деплй' }));
      expect(searchMessagesBySimilarity).toHaveBeenCalledWith(
        {
          readableChannelIds: [CHANNEL],
          text: 'деплй',
          replies: false,
          withoutPullRequests: false,
          after: null,
          take: 21,
        },
        BUDGET,
      );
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
        BUDGET,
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

  describe('limits (UL-907)', () => {
    const refusal = async (promise: Promise<unknown>) => {
      const error: unknown = await promise.catch((e: unknown) => e);
      if (!(error instanceof HttpException))
        throw new Error('expected a refusal', { cause: error });
      return { status: error.getStatus(), body: error.getResponse() };
    };
    const timeouts = async () => (await metrics.searchTimeouts.get()).values[0]?.value;
    const slow = () => service.searchMessages('dev', USER, query({ q: 'deploy' }));

    it('answers 422 and counts it when the full-text search runs out of time', async () => {
      searchMessages.mockRejectedValue(new SearchTimeoutError('late'));
      expect(await refusal(slow())).toEqual({
        status: 422,
        body: expect.objectContaining({ code: 'search.timeout' }) as unknown,
      });
      expect(await timeouts()).toBe(1);
      expect(searchMessagesBySimilarity).not.toHaveBeenCalled();
    });

    it('answers 422, not an empty page, when no time is left for the fallback', async () => {
      searchMessagesBySimilarity.mockRejectedValue(new SearchTimeoutError('late'));
      expect((await refusal(slow())).status).toBe(422);
    });

    it('answers 429 with a wait when every search connection is busy', async () => {
      searchMessages.mockRejectedValue(new SearchBusyError('full'));
      expect(await refusal(slow())).toEqual({
        status: 429,
        body: expect.objectContaining({
          code: 'request.rate_limited',
          retryAfterMs: 2000,
        }) as unknown,
      });
      expect(await timeouts()).toBe(0);
    });

    it('leaves any other failure as it is', async () => {
      const failure = new Error('database down');
      searchMessages.mockRejectedValue(failure);
      await expect(slow()).rejects.toBe(failure);
    });

    it('gives all queries of one search the same budget, and the next search a new one', async () => {
      await slow();
      const shared = searchMessages.mock.calls[0]?.[1];
      expect(searchMessagesBySimilarity.mock.calls[0]?.[1]).toBe(shared);
      await slow();
      expect(searchMessages.mock.calls[1]?.[1]).not.toBe(shared);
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
        BUDGET,
      );
    });

    it('answers an empty page, not an error, when only foreign channels are requested', async () => {
      await expect(
        service.searchMessages('dev', USER, { ...query({ q: 'x' }), channelIds: [FOREIGN] }),
      ).resolves.toEqual({ items: [], nextCursor: null, approximate: false });
      expect(searchMessages).toHaveBeenCalledWith(
        expect.objectContaining({ readableChannelIds: [] }),
        BUDGET,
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
      expect(searchMessages).toHaveBeenCalledWith(expect.objectContaining(filters), BUDGET);
      expect(searchMessagesBySimilarity).toHaveBeenCalledWith(
        expect.objectContaining(filters),
        BUDGET,
      );
    });
  });

  describe('names of mentioned people (UL-846)', () => {
    const ANN = '0193a6f2-7c1e-7d4b-9a2f-3e5c8b1d0f42';
    const mentioning = (index: number, rank: number): MessageHitRow => ({
      ...hitRow(index, rank),
      body: `deploy <@${ANN}>`,
      body_text: 'deploy @',
      headline: `${HIGHLIGHT_START}deploy${HIGHLIGHT_STOP} @`,
    });

    it('highlights again, in one query, only the returned hits that name someone', async () => {
      const [first, plain, extra] = [mentioning(1, 0.3), hitRow(2, 0.2), mentioning(3, 0.1)];
      searchMessages.mockResolvedValue([first, plain, extra]);
      findMentionNames.mockResolvedValue(new Map([[ANN, 'Ann']]));
      headlines.mockResolvedValue(
        new Map([[first.id, `${HIGHLIGHT_START}deploy${HIGHLIGHT_STOP} @Ann`]]),
      );

      const page = await service.searchMessages('dev', USER, query({ q: 'deploy', limit: '2' }));

      expect(findMentionNames).toHaveBeenCalledExactlyOnceWith(WORKSPACE, [first.body, plain.body]);
      expect(headlines).toHaveBeenCalledExactlyOnceWith(
        [{ id: first.id, text: 'deploy @Ann' }],
        'deploy',
        BUDGET,
      );
      // The very budget of the search before it, not a new 3 s (UL-907).
      expect(headlines.mock.calls[0]?.[2]).toBe(searchMessages.mock.calls[0]?.[1]);
      expect(page.items.map((hit) => [hit.id, hit.text])).toEqual([
        [first.id, 'deploy @Ann'],
        [plain.id, 'deploy 2'],
      ]);
      expect(page.items[0]?.fragments).toEqual([
        { text: 'deploy', match: true },
        { text: ' @Ann', match: false },
      ]);
    });

    it('keeps the first highlight when the name breaks the match', async () => {
      searchMessages.mockResolvedValue([mentioning(1, 0.3)]);
      findMentionNames.mockResolvedValue(new Map([[ANN, 'Ann']]));
      headlines.mockResolvedValue(new Map([[mentioning(1, 0.3).id, 'deploy @Ann']]));

      const page = await service.searchMessages('dev', USER, query({ q: '"deploy now"' }));

      expect(page.items[0]?.text).toBe('deploy @Ann');
      expect(page.items[0]?.fragments).toEqual([
        { text: 'deploy', match: true },
        { text: ' @', match: false },
      ]);
    });

    it('runs no second highlight query for hits without a name', async () => {
      searchMessages.mockResolvedValue([hitRow(1, 0.2), mentioning(2, 0.1)]);
      await service.searchMessages('dev', USER, query({ q: 'deploy' }));
      expect(headlines).not.toHaveBeenCalled();
    });

    it('shows the name in a similarity hit, without a highlight query', async () => {
      searchMessages.mockResolvedValue([]);
      searchMessagesBySimilarity.mockResolvedValue([{ ...mentioning(1, 0.6), headline: null }]);
      findMentionNames.mockResolvedValue(new Map([[ANN, 'Ann']]));
      const page = await service.searchMessages('dev', USER, query({ q: 'deplyo' }));
      expect(page.items[0]?.fragments).toEqual([{ text: 'deploy @Ann', match: false }]);
      expect(headlines).not.toHaveBeenCalled();
    });
  });
});

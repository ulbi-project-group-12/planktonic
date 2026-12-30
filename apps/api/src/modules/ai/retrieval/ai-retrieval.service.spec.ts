import { Logger } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeEmbeddings } from '../../../../test/fixtures/fake-embeddings.js';
import type { AccessService } from '../../../core/access/access.service.js';
import type { SettingsService } from '../../../core/settings/settings.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { AiEmbedder } from '../ai-embedder.js';
import {
  AiAccessLostError,
  AiEmbedNotConfiguredError,
  AiEmbedResponseInvalidError,
  AiSearchTimeoutError,
} from '../ai-errors.js';
import { classifyAiFailure } from '../ai-failure.js';
import { AI_PRIORITY } from '../ai-priority.js';
import { AiDisabledError, aiSwitchNow, AiSwitchUnknownError } from '../ai-switch.js';
import { type ProviderGate, ProviderGateBusyError } from '../provider-gate.js';
import {
  type AiRetrievalHit,
  AiRetrievalRepository,
  isReadableHit,
} from './ai-retrieval.repository.js';
import { AiRetrievalService } from './ai-retrieval.service.js';

const user = { id: 'user' };
const WORKSPACE = { workspaceId: 'workspace', projectId: null, channelId: null };
const HIT: AiRetrievalHit = {
  chunkId: 'chunk',
  sourceType: 'CHANNEL_WINDOW',
  sourceId: 'channel',
  windowSeq: 1n,
  part: 0,
  channelId: 'channel',
  projectId: 'project',
  messageIds: ['message'],
  distance: 0.25,
  matchesText: true,
  score: 0.03,
};

describe('AiRetrievalService', () => {
  const calls: string[] = [];
  const embed = vi.fn<AiEmbedder['embed']>();
  const listReadableChannelIds = vi.fn<AccessService['listReadableChannelIds']>();
  const listContentReadableProjectIds = vi.fn<AccessService['listContentReadableProjectIds']>();
  const findHybrid = vi.fn<AiRetrievalRepository['findHybrid']>();

  const confirmSend = vi.fn<() => Promise<void>>();

  function service(configured = true) {
    return new AiRetrievalService(
      { listReadableChannelIds, listContentReadableProjectIds } as unknown as AccessService,
      { findHybrid } as unknown as AiRetrievalRepository,
      { configured, embed } as unknown as AiEmbedder,
    );
  }
  const search = (question = 'why?', scope: typeof WORKSPACE | object = {}) =>
    service().search({
      userId: user.id,
      scope: { ...WORKSPACE, ...scope },
      question,
      confirmSend,
    });

  beforeEach(() => {
    calls.length = 0;
    confirmSend.mockReset().mockResolvedValue(undefined);
    embed.mockReset().mockImplementation(() => {
      calls.push('embed');
      return Promise.resolve({ vectors: [[1, 2]], model: 'model', tokens: 1 });
    });
    listReadableChannelIds.mockReset().mockImplementation(() => {
      calls.push('access');
      return Promise.resolve(['channel', 'other']);
    });
    listContentReadableProjectIds.mockReset().mockImplementation(() => {
      calls.push('access');
      return Promise.resolve(['project']);
    });
    findHybrid.mockReset().mockImplementation(() => {
      calls.push('query');
      return Promise.resolve([HIT]);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads access after the embedding and right before the query', async () => {
    await expect(search()).resolves.toEqual([HIT]);

    expect(calls).toEqual(['embed', 'access', 'access', 'query']);
    expect(findHybrid).toHaveBeenCalledWith({
      workspaceId: 'workspace',
      model: 'model',
      vector: [1, 2],
      text: 'why?',
      channelIds: ['channel', 'other'],
      projectIds: ['project'],
    });
  });

  it('reads access again for every search', async () => {
    const one = service();
    const request = { userId: user.id, scope: WORKSPACE, question: 'why?', confirmSend };
    await one.search(request);
    listReadableChannelIds.mockResolvedValue(['other']);
    listContentReadableProjectIds.mockResolvedValue([]);
    await one.search(request);

    expect(findHybrid).toHaveBeenLastCalledWith(
      expect.objectContaining({ channelIds: ['other'], projectIds: [] }),
    );
  });

  it('does not query for someone who may read nothing', async () => {
    listReadableChannelIds.mockResolvedValue([]);
    listContentReadableProjectIds.mockResolvedValue([]);

    await expect(search()).resolves.toEqual([]);
    expect(findHybrid).not.toHaveBeenCalled();
  });

  it('narrows both lists to the project of the scope', async () => {
    await search('why?', { projectId: 'project' });

    expect(listReadableChannelIds).toHaveBeenCalledWith(user, 'workspace', 'project');
    expect(listContentReadableProjectIds).toHaveBeenCalledWith(user, 'workspace', 'project');
  });

  it('keeps the one channel of the scope, without the content of its project', async () => {
    await search('why?', { projectId: 'project', channelId: 'channel' });

    expect(findHybrid).toHaveBeenCalledWith(
      expect.objectContaining({ channelIds: ['channel'], projectIds: [] }),
    );
  });

  it('does not take a channel from the scope that the user cannot read', async () => {
    await expect(search('why?', { projectId: 'project', channelId: 'closed' })).resolves.toEqual(
      [],
    );
    expect(findHybrid).not.toHaveBeenCalled();
  });

  it('answers an empty question without any call', async () => {
    await expect(search(' \n ')).resolves.toEqual([]);
    expect(calls).toEqual([]);
  });

  it('sends the trimmed question as a person waiting, with their signal', async () => {
    const { signal } = new AbortController();
    const question = ' why? ';
    await service().search({ userId: user.id, scope: WORKSPACE, question, confirmSend, signal });

    expect(embed).toHaveBeenCalledWith({
      inputs: ['why?'],
      priority: AI_PRIORITY.INTERACTIVE,
      beforeSend: confirmSend,
      signal,
    });
  });

  it.each([
    ['exactly the limit', 'a'.repeat(4000), 'a'.repeat(4000)],
    ['one letter more', 'a'.repeat(4001), 'a'.repeat(4000)],
    ['a pair across the limit', `${'a'.repeat(3999)}😀b`, 'a'.repeat(3999)],
    ['a pair that just fits', `${'a'.repeat(3998)}😀b`, `${'a'.repeat(3998)}😀`],
  ])('cuts a long question, for both branches: %s', async (_, question, sent) => {
    await search(question);
    expect(embed.mock.calls[0]?.[0].inputs).toEqual([sent]);
    expect(findHybrid.mock.calls[0]?.[0].text).toBe(sent);
  });

  it('does not scan for a request that was cancelled meanwhile', async () => {
    const controller = new AbortController();
    listReadableChannelIds.mockImplementation(() => {
      controller.abort(new Error('cancelled'));
      return Promise.resolve(['channel']);
    });
    const { signal } = controller;

    await expect(
      service().search({
        userId: user.id,
        scope: WORKSPACE,
        question: 'why?',
        confirmSend,
        signal,
      }),
    ).rejects.toThrow('cancelled');
    expect(findHybrid).not.toHaveBeenCalled();
  });

  describe('the last check before the question leaves', () => {
    const fake = new FakeEmbeddings();
    beforeAll(() => fake.start());
    afterAll(() => fake.stop());
    beforeEach(() => {
      fake.reset();
    });

    /** A search through the real embedder; `whileWaiting` runs during the wait for its slot. */
    function searchFor(settings: { fresh: boolean; enabled: boolean }, whileWaiting = () => {}) {
      const gate = {
        acquire: () => {
          whileWaiting();
          return Promise.resolve({ allowed: true, day: 1 });
        },
        succeeded: () => Promise.resolve(),
        settle: () => Promise.resolve(),
      } as unknown as ProviderGate;
      const embedder = new AiEmbedder(
        {
          baseURL: fake.baseUrl,
          apiKey: 'unit-key',
          model: 'fake-embed',
          batchSize: 1,
          limits: { rpm: 1, rpd: 1, backgroundShare: 1 },
        },
        gate,
      );
      const stub = { isFresh: () => settings.fresh, get: () => settings.enabled };
      return new AiRetrievalService(
        { listReadableChannelIds, listContentReadableProjectIds } as unknown as AccessService,
        { findHybrid } as unknown as AiRetrievalRepository,
        embedder,
      ).search({
        userId: user.id,
        scope: WORKSPACE,
        question: 'why?',
        confirmSend: () => {
          const state = aiSwitchNow(stub as unknown as SettingsService);
          if (state === 'on') return Promise.resolve();
          return Promise.reject(
            state === 'off' ? new AiDisabledError() : new AiSwitchUnknownError(),
          );
        },
      });
    }

    it('lets it go while the switch is on', async () => {
      await expect(searchFor({ fresh: true, enabled: true })).resolves.toEqual([HIT]);
      expect(fake.inputs).toEqual([['why?']]);
    });

    it.each([
      ['switched off', { enabled: false }, AiDisabledError],
      ['too old to tell', { fresh: false }, AiSwitchUnknownError],
    ])('sends nothing when AI is %s after the wait for a slot', async (_, change, error) => {
      const settings = { fresh: true, enabled: true };

      await expect(
        searchFor(settings, () => Object.assign(settings, change)),
      ).rejects.toBeInstanceOf(error);
      expect(fake.requests).toEqual([]);
      expect(calls).toEqual([]);
    });
  });

  it('refuses without an embedding provider', async () => {
    const request = { userId: user.id, scope: WORKSPACE, question: 'why?', confirmSend };
    await expect(service(false).search(request)).rejects.toBeInstanceOf(AiEmbedNotConfiguredError);
    expect(calls).toEqual([]);
  });

  it('lets a closed gate through', async () => {
    const busy = new ProviderGateBusyError({ reason: 'cooldown', retryInMs: 5 });
    embed.mockRejectedValue(busy);
    await expect(search()).rejects.toBe(busy);
    expect(calls).toEqual([]);
  });

  it('ends a refused question vector as a failure with a code, never as nothing found', async () => {
    const refused = new AiEmbedResponseInvalidError('no_direction', 'model', 1);
    embed.mockRejectedValue(refused);

    await expect(search()).rejects.toBe(refused);
    expect(calls).toEqual([]);
    // What the pipeline stores and shows the author.
    expect(classifyAiFailure(refused)).toEqual({ code: 'ai.generation_failed', retryable: false });
  });

  it('logs a timed out search without the question (UL-1082)', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const timeout = new AiSearchTimeoutError();
    findHybrid.mockRejectedValue(timeout);

    await expect(search('marker-question')).rejects.toBe(timeout);

    expect(warn.mock.calls).toEqual([
      ['search timed out user=user workspace=workspace channels=2 projects=1'],
    ]);
  });

  it('logs counts, never the question', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    await search('marker-question');

    expect(log).toHaveBeenCalledOnce();
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).toMatch(/^search user=user workspace=workspace channels=2 projects=1 hits=1 /);
    expect(line).not.toContain('marker-question');
  });

  describe('confirmReadable', () => {
    it('passes while every hit is readable, and reads access each time', async () => {
      const one = service();
      await one.confirmReadable(user.id, 'workspace', [HIT]);
      listReadableChannelIds.mockResolvedValue(['other']);

      await expect(
        one.confirmReadable(user.id, 'workspace', [{ ...HIT, channelId: 'other' }, HIT]),
      ).rejects.toBeInstanceOf(AiAccessLostError);
    });

    it('has nothing to ask without hits', async () => {
      await service().confirmReadable(user.id, 'workspace', []);
      expect(calls).toEqual([]);
    });
  });
});

describe('isReadableHit', () => {
  const scope = { channelIds: ['channel'], projectIds: ['project'] };

  it.each([
    ['a readable channel', 'channel', 'other', true],
    ['a closed channel of a readable project', 'closed', 'project', false],
    ['no channel, a readable project', null, 'project', true],
    ['no channel, another project', null, 'other', false],
    ['neither', null, null, false],
  ])('%s', (_, channelId, projectId, readable) => {
    expect(isReadableHit({ channelId, projectId }, scope)).toBe(readable);
  });
});

describe('AiRetrievalRepository', () => {
  const lists = { workspaceId: 'w', model: 'm', channelIds: ['open-channel'], projectIds: ['p'] };

  it.each([Number.NaN, Infinity, 1e39])('sends no query for a vector with %d', async (value) => {
    const $transaction = vi.fn();
    const repository = new AiRetrievalRepository({ $transaction } as never);
    const search = { ...lists, vector: [1, value], text: 'why' };

    await expect(repository.findNearest(search)).rejects.toThrow(RangeError);
    await expect(repository.findHybrid(search)).rejects.toThrow(RangeError);
    expect($transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['findNearest', 1],
    ['findByText', 1],
    ['findHybrid', 2],
  ] as const)(
    '%s starts the filter of every read of the table with access',
    async (method, reads) => {
      const statements: Prisma.Sql[] = [];
      // The limit comes as a template, the search as the `Prisma.sql` it was built as.
      const $queryRaw = (query: TemplateStringsArray | Prisma.Sql) => {
        if ('sql' in query) statements.push(query);
        return Promise.resolve([]);
      };
      const $transaction = (run: (tx: object) => unknown) => run({ $queryRaw });
      const repository = new AiRetrievalRepository({ $transaction } as never);

      await repository[method]({ ...lists, vector: [1], text: 'marker-question' });

      expect(statements).toHaveLength(1);
      const { sql, values } = statements[0]!;
      // Each read is cut out up to its own WHERE, so a filter of another one does not count for it.
      const filters = sql.split('FROM ai_chunks').slice(1);
      expect(filters).toHaveLength(reads);
      for (const filter of filters) {
        expect(filter.slice(filter.indexOf('WHERE'))).toMatch(
          /^WHERE workspace_id = \?::uuid\s+AND model = \?\s+AND \(channel_id = ANY\(\?::uuid\[\]\)\s+OR \(channel_id IS NULL AND project_id = ANY\(\?::uuid\[\]\)\)\)/,
        );
      }
      expect(sql).not.toMatch(/\bJOIN\b/i);
      expect(sql).not.toContain('marker-question');
      expect(
        values.filter((value) => Array.isArray(value) && value[0] === 'open-channel'),
      ).toHaveLength(reads);
    },
  );
});

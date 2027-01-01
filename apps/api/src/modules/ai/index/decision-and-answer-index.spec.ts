// UL-392: the jobs of a decision and of a standup answer, on a stand-in for the tables they touch and a
// fake embeddings server. The SQL, the locks and the access rules run in
// test/integration/ai-index-decisions.int-spec.ts.
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeEmbeddings } from '../../../../test/fixtures/fake-embeddings.js';
import { MetricsService } from '../../../core/metrics/metrics.service.js';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import { settingsStub } from '../../../core/settings/settings.testing.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { AiEmbedder } from '../ai-embedder.js';
import type { ProviderGate } from '../provider-gate.js';
import { AiChunkRepository } from './ai-chunk.repository.js';
import { AiIndexProcessor } from './ai-index.processor.js';
import { DecisionIndexHandler } from './decision-index.handler.js';
import { StandupAnswerIndexHandler } from './standup-answer-index.handler.js';

const ID = '0198c1a2-0000-7000-8000-000000000001';
const fake = new FakeEmbeddings();

/** What the writes ran, in order. */
let writes: string[];
/** The values of the inserted rows. */
let inserted: unknown[][];
/** Null once it is gone. */
let decision: object | null;
let answer: object | null;
/** What the answer was read by. */
let asked: unknown[];

const database = {
  $transaction: <T>(run: (tx: unknown) => Promise<T>) => run(database),
  $queryRaw: (sql: TemplateStringsArray) => {
    writes.push(sql.join('?'));
    return Promise.resolve([]);
  },
  $executeRaw: (_sql: TemplateStringsArray, ...rows: Prisma.Sql[]) => {
    writes.push('insert');
    inserted.push(rows[0]!.values);
    return Promise.resolve(1);
  },
  decision: { findUnique: () => Promise.resolve(decision) },
  standupAnswer: {
    findUnique: () =>
      Promise.resolve(answer && { id: 'answer', message: { channelId: 'channel' } }),
    findFirst: ({ where }: { where: unknown }) => {
      asked.push(where);
      return Promise.resolve(answer);
    },
  },
  channel: {
    findUnique: () =>
      Promise.resolve({
        type: 'PUBLIC',
        name: 'team',
        workspaceId: 'workspace',
        projectId: 'project',
      }),
  },
  aiChunk: {
    findMany: () => Promise.resolve([]),
    deleteMany: () => Promise.resolve({ count: 0 }),
  },
};

const gate = {
  epoch: () => Promise.resolve('0'),
  acquire: () => Promise.resolve({ allowed: true, day: 1 }),
  settle: () => Promise.resolve(),
  succeeded: () => Promise.resolve(),
} as unknown as ProviderGate;
let embedder: AiEmbedder;

beforeAll(() => fake.start());
afterAll(() => fake.stop());
beforeEach(() => {
  vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  fake.reset();
  [writes, inserted, asked] = [[], [], []];
  decision = {
    title: 'Use Postgres',
    body: 'One database.',
    status: 'ACCEPTED',
    supersedeReason: null,
    createdAt: new Date(),
    projectId: 'project',
    project: { workspaceId: 'workspace' },
    supersededBy: null,
  };
  answer = {
    run: { localDate: '2026-12-10' },
    message: {
      bodyText: 'The certificate',
      createdAt: new Date(),
      editedAt: null,
      author: { name: 'Anna' },
    },
  };
  embedder = new AiEmbedder(
    {
      baseURL: fake.baseUrl,
      apiKey: 'test-key',
      model: 'fake-embed',
      batchSize: 10,
      limits: { rpm: 100, rpd: 10_000, backgroundShare: 1 },
    },
    gate,
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

function run(name: string, data: Record<string, string>) {
  const chunks = new AiChunkRepository(database as unknown as PrismaService);
  const processor = new AiIndexProcessor(
    [new DecisionIndexHandler(chunks, embedder), new StandupAnswerIndexHandler(chunks, embedder)],
    embedder,
    settingsStub(),
    new MetricsService(),
    gate,
  );
  const job = { name, data, updateData: () => Promise.resolve() };
  return processor.process(job as unknown as Job<Record<string, string>>);
}

/** type, id, window, part, workspace, project, channel, message ids, content. */
const rows = () => inserted.map((values) => values.slice(0, 9));

describe('ai.index reindex-decision (UL-392)', () => {
  const job = () => run('reindex-decision', { decisionId: ID });

  it('stores a chunk of the project without a channel, under a lock on the decision', async () => {
    await expect(job()).resolves.toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });

    expect(rows()).toEqual([
      [
        'DECISION',
        ID,
        0n,
        0,
        'workspace',
        'project',
        null,
        [],
        'Decision · Use Postgres · ACCEPTED\nOne database.',
      ],
    ]);
    expect(writes).toEqual(['SELECT id FROM decisions WHERE id = ?::uuid FOR SHARE', 'insert']);
  });

  it('skips a decision that is gone', async () => {
    decision = null;
    await expect(job()).resolves.toMatchObject({ outcome: 'SKIPPED' });
    expect(writes).toEqual([]);
  });
});

describe('ai.index reindex-standup-answer (UL-392)', () => {
  const job = () => run('reindex-standup-answer', { messageId: ID });

  it('stores one chunk of the channel and its project, under a lock on the channel', async () => {
    await expect(job()).resolves.toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });

    expect(rows()).toEqual([
      [
        'STANDUP_ANSWER',
        'answer',
        0n,
        0,
        'workspace',
        'project',
        'channel',
        [ID],
        'Standup 2026-12-10 · Anna\nThe certificate',
      ],
    ]);
    // Only a live reply, in the channel that is locked: an older api deletes the message alone.
    expect(asked[0]).toEqual({
      id: 'answer',
      messageId: ID,
      message: { channelId: 'channel', deletedAt: null },
    });
    expect(writes).toEqual(['SELECT id FROM channels WHERE id = ?::uuid FOR SHARE', 'insert']);
  });

  it('skips a reply that has no answer any more', async () => {
    answer = null;
    await expect(job()).resolves.toMatchObject({ outcome: 'SKIPPED' });
    expect(fake.requests).toEqual([]);
  });
});

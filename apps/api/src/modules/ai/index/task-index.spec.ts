// UL-391: the job of a task, on a stand-in for the two tables it touches and a fake embeddings server.
// The SQL, the lock and the access rules run in test/integration/ai-index-tasks.int-spec.ts.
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
import { TaskIndexHandler } from './task-index.handler.js';

const TASK = '0198c1a2-0000-7000-8000-000000000001';
const fake = new FakeEmbeddings();

interface Row {
  id: string;
  windowSeq: bigint;
  part: number;
  contentHash: string;
  model: string;
  content: string;
  projectId: unknown;
  channelId: unknown;
}

let row: Row | undefined;
let title: string | null;
/** What the writes ran, in order. */
let writes: string[];

const database = {
  $transaction: <T>(run: (tx: unknown) => Promise<T>) => run(database),
  $queryRaw: (sql: TemplateStringsArray) => {
    writes.push(sql.join('?'));
    return Promise.resolve([]);
  },
  $executeRaw: (_sql: TemplateStringsArray, value: Prisma.Sql) => {
    writes.push('insert');
    const [, , , , , projectId, channelId, , content, contentHash, model] = value.values;
    row = { id: 'row', windowSeq: 0n, part: 0, projectId, channelId } as Row;
    Object.assign(row, { content, contentHash, model });
    return Promise.resolve(1);
  },
  task: {
    findUnique: () =>
      Promise.resolve(
        title === null
          ? null
          : {
              number: 12,
              title,
              description: 'Ship it.',
              blockedReason: null,
              createdAt: new Date(),
              projectId: 'project',
              project: { key: 'WEB', workspaceId: 'workspace' },
              column: { name: 'To do' },
              events: [],
            },
      ),
  },
  aiChunk: {
    findMany: () => Promise.resolve(row ? [row] : []),
    deleteMany: () => {
      row = undefined;
      return Promise.resolve({ count: 1 });
    },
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
  [row, title, writes] = [undefined, 'Release', []];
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

function run(client: AiEmbedder = embedder) {
  const chunks = new AiChunkRepository(database as unknown as PrismaService);
  const processor = new AiIndexProcessor(
    [new TaskIndexHandler(chunks, client)],
    client,
    settingsStub(),
    new MetricsService(),
    gate,
  );
  const job = { name: 'reindex-task', data: { taskId: TASK }, updateData: () => Promise.resolve() };
  return processor.process(job as unknown as Job<Record<string, string>>);
}

describe('ai.index reindex-task (UL-391)', () => {
  it('stores a chunk of the project without a channel, under a lock on the task', async () => {
    await expect(run()).resolves.toMatchObject({ outcome: 'DONE', counts: { embedded: 1 } });

    expect(row).toMatchObject({
      content: 'WEB-12 · Release · To do\nShip it.',
      projectId: 'project',
      channelId: null,
    });
    expect(writes).toEqual(['SELECT id FROM tasks WHERE id = ?::uuid FOR SHARE', 'insert']);
  });

  it('costs no call when the text is the same, and one when it changed', async () => {
    await run();
    fake.requests.length = 0;

    await expect(run()).resolves.toMatchObject({ counts: { embedded: 0, unchanged: 1 } });
    expect(fake.requests).toEqual([]);

    title = 'Ship';
    await run();
    expect(fake.inputs.flat()).toEqual(['WEB-12 · Ship · To do\nShip it.']);
  });

  it('skips a task that is gone', async () => {
    title = null;
    await expect(run()).resolves.toMatchObject({ outcome: 'SKIPPED' });
    expect(writes).toEqual([]);
  });
});

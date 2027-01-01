// UL-1093: `ai reindex-project` puts the tasks, decisions and standup answers that a project already
// has into the AI search index. The command of the server CLI writes the event, and its job walks real
// Postgres, with a fake embeddings server. No worker runs here: the job runs only where a test calls
// `job`.
import type { INestApplicationContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { DelayedError, type Job } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AiIndexCommandService } from '../../src/cli/ai-index/ai-index-command.service.js';
import { CliModule } from '../../src/cli/cli.module.js';
import { EXIT, runAiCommand } from '../../src/cli/run-cli.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { AiEmbedder } from '../../src/modules/ai/ai-embedder.js';
import { AiChunkRepository } from '../../src/modules/ai/index/ai-chunk.repository.js';
import type { AiIndexResult } from '../../src/modules/ai/index/ai-index-job.js';
import { AiIndexProcessor } from '../../src/modules/ai/index/ai-index.processor.js';
import {
  AI_INDEX_PAGE_SOURCES,
  ProjectIndexHandler,
} from '../../src/modules/ai/index/project-index.handler.js';
import { ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { StandupRunRepository } from '../../src/modules/standups/standup-run.repository.js';
import { FakeEmbeddings } from '../fixtures/fake-embeddings.js';
import { authorization } from './support/http.js';
import { type SearchFixture, searchHelpers } from './support/search.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';
import { caseTimeout } from './support/wait.js';

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  rateLimits: NO_RATE_LIMITS,
});
const { fixture, send } = searchHelpers(stand);
const fake = new FakeEmbeddings();
const app = () => stand.apps[0]!;
const prisma = () => stand.prisma as unknown as PrismaService;
const actor = { kind: 'cli', host: 'int-host', osUser: 'int-user' } as const;
const DAY = '2026-12-10';

let cli: INestApplicationContext | undefined;
let gate: ProviderGate;
let embedder: AiEmbedder;
let f: SearchFixture;

beforeAll(async () => {
  await fake.start();
  cli = await NestFactory.createApplicationContext(CliModule, {
    abortOnError: false,
    logger: false,
  });
});
afterAll(async () => {
  await cli?.close();
  await fake.stop();
});
beforeEach(async () => {
  fake.reset();
  // A window no real minute boundary can cross.
  const url = app().get(ConfigService).getOrThrow<string>('REDIS_URL');
  gate = new ProviderGate(url, settingsStub(), { windowMs: 10_000_000_000_000 });
  embedder = new AiEmbedder(
    {
      baseURL: fake.baseUrl,
      apiKey: 'int-test-key',
      model: 'fake-embed',
      batchSize: 10,
      limits: { rpm: 1000, rpd: 1_000_000, backgroundShare: 1 },
    },
    gate,
  );
  f = await fixture();
  await stand.prisma.boardColumn.createMany({
    data: BASE_BOARD_COLUMNS.map((column) => ({ ...column, projectId: f.projectId })),
  });
});
afterEach(() => {
  gate.onApplicationShutdown();
});

type Data = Record<string, string>;

/** The job as the queue runs it: through its pauses, keeping the data that it saves. */
async function job(data: Data = { projectId: f.projectId }): Promise<AiIndexResult> {
  const processor = new AiIndexProcessor(
    [new ProjectIndexHandler(new AiChunkRepository(prisma()), embedder)],
    embedder,
    settingsStub(),
    new MetricsService(),
    gate,
  );
  let saved = data;
  for (;;) {
    const fakeJob = {
      name: 'reindex-project',
      data: saved,
      updateData: (next: Data) => Promise.resolve(void (saved = next)),
      moveToDelayed: () => Promise.resolve(),
    };
    try {
      return await processor.process(fakeJob as unknown as Job<Data>, 'token');
    } catch (error) {
      if (!(error instanceof DelayedError)) {
        throw Object.assign(error as Error, { jobData: saved });
      }
    }
  }
}

async function command(projectId: string): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const add = (line: string) => lines.push(line);
  const code = await runAiCommand(
    { kind: 'ai.reindex-project', projectId, reason: 'UL-1093' },
    cli!.get(AiIndexCommandService),
    actor,
    { out: add, err: add },
  );
  return { code, text: lines.join('\n') };
}

async function api(method: string, path: string, body: object) {
  const { key } = await stand.prisma.project.findUniqueOrThrow({ where: { id: f.projectId } });
  const response = await fetch(
    `${await app().getUrl()}/api/workspaces/${f.slug}/projects/${key}${path}`,
    {
      method,
      headers: {
        authorization: await authorization(app(), DEFAULT_AUTHOR_ID),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
  expect(response.ok).toBe(true);
}

async function createDecision(title: string): Promise<string> {
  const source = await send(f.publicChannelId, `Let us talk about ${title}`);
  await api('POST', '/decisions', {
    title,
    body: `Because of ${title}.`,
    sourceMessageId: source.id,
  });
  return (await stand.prisma.decision.findFirstOrThrow({ where: { title } })).id;
}

/** A standup in the public channel of the fixture, answered once. */
async function answeredStandup(text: string) {
  await stand.prisma.projectMember.updateMany({
    where: { projectId: f.projectId, userId: DEFAULT_AUTHOR_ID },
    data: { role: 'ADMIN' },
  });
  await api('PUT', '/standup', {
    channelId: f.publicChannelId,
    questions: [{ text: 'What did you do?' }],
    localTime: '09:00',
    days: [1, 2, 3, 4, 5, 6, 7],
    tz: 'UTC',
    enabled: true,
  });
  const config = await stand.prisma.standupConfig.findUniqueOrThrow({
    where: { projectId: f.projectId },
  });
  await new StandupRunRepository(prisma()).openRun(config.id, new Date(`${DAY}T09:00:00.000Z`));
  const run = await stand.prisma.standupRun.findFirstOrThrow({ where: { configId: config.id } });
  const [question] = run.questions as { id: string }[];
  await api('PUT', `/standup/runs/${DAY}/answer`, {
    answers: [{ questionId: question!.id, text }],
    base: null,
  });
  return {
    configId: config.id,
    ...(await stand.prisma.standupAnswer.findFirstOrThrow({ where: { runId: run.id } })),
  };
}

/** By the name of the type: the database orders an enum by its declaration. */
const chunks = async () =>
  (await stand.prisma.aiChunk.findMany()).sort((a, b) => a.sourceType.localeCompare(b.sourceType));

/** A row as some earlier run left it, written past the indexer. */
async function plant(row: {
  sourceType: 'CHANNEL_WINDOW' | 'TASK';
  sourceId: string;
  projectId: string;
  channelId: string | null;
  content: string;
}) {
  const vector = `[${Array<number>(1024).fill(1).join(',')}]`;
  await stand.prisma.$executeRaw`
    INSERT INTO ai_chunks (source_type, source_id, window_seq, part, workspace_id, project_id,
                           channel_id, message_ids, content, content_hash, model,
                           source_updated_at, embedding)
    VALUES (${row.sourceType}::text::ai_chunk_source, ${row.sourceId}::uuid, 1, 0,
            ${f.workspaceId}::uuid, ${row.projectId}::uuid, ${row.channelId}::uuid,
            '{}'::uuid[], ${row.content}, ${'0'.repeat(64)}, 'old-model', now(), ${vector}::vector)`;
}

/** A task, a decision and an answer that were made while nothing was indexed. */
async function existing() {
  await api('POST', '/tasks', { title: 'Release', description: 'About it.' });
  const decisionId = await createDecision('Postgres');
  const answer = await answeredStandup('The certificate');
  await stand.prisma.outbox.deleteMany();
  return { decisionId, answer };
}

describe('ai reindex-project (UL-1093)', () => {
  it('leaves a job in the outbox and a record in the journal', async () => {
    expect((await command(f.projectId)).code).toBe(EXIT.ok);

    expect(await stand.prisma.outbox.findMany()).toMatchObject([
      { type: 'ai.index.project', payload: { projectId: f.projectId } },
    ]);
    expect(await stand.prisma.auditLog.findMany()).toMatchObject([
      {
        actorKind: 'CLI',
        action: 'ai_index.reindex_project',
        targetType: 'project',
        targetId: f.projectId,
        reason: 'UL-1093',
      },
    ]);
  });

  it('refuses an unknown project, and writes nothing', async () => {
    await stand.prisma.outbox.deleteMany();

    const unknown = await command(DEFAULT_AUTHOR_ID);

    expect(unknown.code).toBe(EXIT.failed);
    expect(unknown.text).toContain('ai_index.project_not_found');
    expect(await stand.prisma.outbox.count()).toBe(0);
    expect(await stand.prisma.auditLog.count()).toBe(0);
  });

  it('gives every source its chunk and its readers, and costs no call the second time', async () => {
    const { decisionId, answer } = await existing();
    // The standup posts elsewhere now: the answer stays with the channel of its reply.
    const next = await stand.prisma.channel.create({
      data: {
        workspaceId: f.workspaceId,
        projectId: f.projectId,
        type: 'PUBLIC',
        name: `standup-${answer.id}`,
        createdById: DEFAULT_AUTHOR_ID,
      },
    });
    await stand.prisma.standupConfig.update({
      where: { id: answer.configId },
      data: { channelId: next.id },
    });

    await expect(job()).resolves.toMatchObject({
      outcome: 'DONE',
      tasks: 1,
      decisions: 1,
      answers: 1,
      counts: { embedded: 3 },
    });
    const scope = { workspaceId: f.workspaceId, projectId: f.projectId };
    expect(await chunks()).toEqual([
      expect.objectContaining({ ...scope, sourceType: 'DECISION', sourceId: decisionId }),
      expect.objectContaining({
        ...scope,
        sourceType: 'STANDUP_ANSWER',
        sourceId: answer.id,
        channelId: f.publicChannelId,
        messageIds: [answer.messageId],
      }),
      expect.objectContaining({ ...scope, sourceType: 'TASK', channelId: null }),
    ]);

    fake.requests.length = 0;
    await expect(job()).resolves.toMatchObject({
      outcome: 'DONE',
      counts: { embedded: 0, unchanged: 3 },
    });
    expect(fake.requests).toEqual([]);
  });

  it('replaces a chunk after a renamed column and drops those without a source', async () => {
    const { decisionId, answer } = await existing();
    await job();
    await stand.prisma.boardColumn.updateMany({
      where: { projectId: f.projectId, category: 'TODO' },
      data: { name: 'Backlog' },
    });
    // Gone behind the back of the index, as after a rollback.
    await stand.prisma.decision.delete({ where: { id: decisionId } });
    await stand.prisma.message.update({
      where: { id: answer.messageId },
      data: { deletedAt: new Date() },
    });
    // Neither is this command's to delete: a row without a source in another project, and a row
    // of a channel of this one. Their other model does not count for this project's tasks either.
    const other = await stand.prisma.project.create({
      data: { workspaceId: f.workspaceId, key: 'OTHER', name: 'Other' },
    });
    await plant({
      sourceType: 'TASK',
      sourceId: DEFAULT_AUTHOR_ID,
      projectId: other.id,
      channelId: null,
      content: 'of another project',
    });
    await plant({
      sourceType: 'CHANNEL_WINDOW',
      sourceId: f.publicChannelId,
      projectId: f.projectId,
      channelId: f.publicChannelId,
      content: 'of a channel',
    });
    fake.requests.length = 0;

    await expect(job()).resolves.toMatchObject({
      outcome: 'DONE',
      answers: 0,
      counts: { embedded: 1, deleted: 2 },
    });
    expect((await chunks()).map(({ content }) => content).sort()).toEqual([
      expect.stringContaining(' · Release · Backlog\n'),
      'of a channel',
      'of another project',
    ]);
  });

  it(
    'walks more than a page, and goes on where a failed call stopped it',
    async () => {
      const column = await stand.prisma.boardColumn.findFirstOrThrow({
        where: { projectId: f.projectId, category: 'TODO' },
      });
      const count = AI_INDEX_PAGE_SOURCES + 3;
      await stand.prisma.task.createMany({
        data: Array.from({ length: count }, (_, n) => ({
          projectId: f.projectId,
          number: n + 1,
          title: `Task ${String(n)}`,
          authorId: DEFAULT_AUTHOR_ID,
          columnId: column.id,
          position: `a${String(n).padStart(3, '0')}`,
        })),
      });
      fake.failures = [...Array<null>(AI_INDEX_PAGE_SOURCES + 1).fill(null), { status: 503 }];

      const stopped = await job().catch((error: unknown) => error as { jobData: Data });
      expect(stopped).toHaveProperty('jobData.tasks', String(AI_INDEX_PAGE_SOURCES + 1));
      fake.requests.length = 0;

      await expect(job((stopped as { jobData: Data }).jobData)).resolves.toMatchObject({
        outcome: 'DONE',
        tasks: count,
      });
      expect(fake.requests).toHaveLength(2);
      expect(await stand.prisma.aiChunk.count({ where: { sourceType: 'TASK' } })).toBe(count);
    },
    caseTimeout(2),
  );
});

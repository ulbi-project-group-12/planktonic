// UL-391: a task is in the AI search index as one chunk of its project. The routes write the events,
// and only members of the project find it. Real Postgres and Redis, a fake embeddings server. No
// worker runs here: a job runs only where a test calls `job`.
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AccessService } from '../../src/core/access/access.service.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { AiEmbedder } from '../../src/modules/ai/ai-embedder.js';
import { AiSourcesRepository } from '../../src/modules/ai/ai-sources.repository.js';
import { AiChunkRepository } from '../../src/modules/ai/index/ai-chunk.repository.js';
import type { AiIndexResult } from '../../src/modules/ai/index/ai-index-job.js';
import { AiIndexProcessor } from '../../src/modules/ai/index/ai-index.processor.js';
import { TaskIndexHandler } from '../../src/modules/ai/index/task-index.handler.js';
import { ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { AiRetrievalRepository } from '../../src/modules/ai/retrieval/ai-retrieval.repository.js';
import { AiRetrievalService } from '../../src/modules/ai/retrieval/ai-retrieval.service.js';
import { AiTaskSources } from '../../src/modules/ai/sources/ai-task-sources.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { FakeEmbeddings } from '../fixtures/fake-embeddings.js';
import { authorization } from './support/http.js';
import { type SearchFixture, searchHelpers } from './support/search.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  rateLimits: NO_RATE_LIMITS,
});
const { fixture, member } = searchHelpers(stand);
const fake = new FakeEmbeddings();
const app = () => stand.apps[0]!;
const prisma = () => stand.prisma as unknown as PrismaService;

let gate: ProviderGate;
let embedder: AiEmbedder;
let f: SearchFixture;
let doneColumnId: string;

beforeAll(() => fake.start());
afterAll(() => fake.stop());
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
      limits: { rpm: 100, rpd: 1_000_000, backgroundShare: 1 },
    },
    gate,
  );
  f = await fixture();
  await stand.prisma.boardColumn.createMany({
    data: BASE_BOARD_COLUMNS.map((column) => ({ ...column, projectId: f.projectId })),
  });
  const done = await stand.prisma.boardColumn.findFirstOrThrow({
    where: { projectId: f.projectId, category: 'DONE' },
  });
  doneColumnId = done.id;
});
afterEach(() => {
  gate.onApplicationShutdown();
});

type Data = Record<string, string>;

function job(data: Data): Promise<AiIndexResult> {
  const processor = new AiIndexProcessor(
    [new TaskIndexHandler(new AiChunkRepository(prisma()), embedder)],
    embedder,
    settingsStub(),
    new MetricsService(),
    gate,
  );
  const fakeJob = { name: 'reindex-task', data, updateData: () => Promise.resolve() };
  return processor.process(fakeJob as unknown as Job<Data>);
}

const events = async () => {
  const rows = await stand.prisma.outbox.findMany({ where: { type: 'ai.index.task' } });
  return rows.map(({ payload }) => payload as Data);
};

/** Runs the jobs of the events written since the last call; returns what they sent. */
async function rebuild(): Promise<string[]> {
  const written = await events();
  await stand.prisma.outbox.deleteMany();
  fake.requests.length = 0;
  for (const data of written) await job(data);
  return fake.inputs.flat();
}

const chunks = () => stand.prisma.aiChunk.findMany({ where: { sourceType: 'TASK' } });

async function api(method: string, path: string, body: object): Promise<Response> {
  return fetch(
    `${await app().getUrl()}/api/workspaces/${f.slug}/projects/${await projectKey()}${path}`,
    {
      method,
      headers: {
        authorization: await authorization(app(), DEFAULT_AUTHOR_ID),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
}

const projectKey = async () =>
  (await stand.prisma.project.findUniqueOrThrow({ where: { id: f.projectId } })).key;

async function createTask(title: string): Promise<{ id: string; key: string }> {
  const response = await api('POST', '/tasks', { title, description: `About ${title}.` });
  expect(response.status).toBe(201);
  const task = await stand.prisma.task.findFirstOrThrow({
    where: { projectId: f.projectId, title },
  });
  return { id: task.id, key: `${await projectKey()}-${String(task.number)}` };
}

const version = async (id: string) =>
  (await stand.prisma.task.findUniqueOrThrow({ where: { id } })).version;

async function patch(task: { id: string; key: string }, body: object) {
  const response = await api('PATCH', `/tasks/${task.key}`, {
    version: await version(task.id),
    ...body,
  });
  expect(response.status).toBe(200);
}

/** What this user's question about the whole workspace, or about the project, finds of tasks. */
async function found(userId: string, question: string): Promise<string[]> {
  const service = new AiRetrievalService(
    app().get(AccessService),
    new AiRetrievalRepository(prisma()),
    embedder,
  );
  const hits = await service.search({
    userId,
    scope: { workspaceId: f.workspaceId, projectId: null, channelId: null },
    question,
    confirmSend: () => Promise.resolve(),
  });
  return hits.filter(({ sourceType }) => sourceType === 'TASK').map(({ sourceId }) => sourceId);
}

describe('a task in the index (UL-391)', () => {
  it('has a chunk with its project and no channel', async () => {
    const task = await createTask('Release');
    expect(await events()).toEqual([{ taskId: task.id }]);

    const sent = await rebuild();

    expect(sent).toEqual([`${task.key} · Release · To do\nAbout Release.`]);
    expect(await chunks()).toEqual([
      expect.objectContaining({
        sourceId: task.id,
        windowSeq: 0n,
        part: 0,
        workspaceId: f.workspaceId,
        projectId: f.projectId,
        channelId: null,
        messageIds: [],
        content: sent[0],
      }),
    ]);
  });

  it('follows a new text, a blocker and another column', async () => {
    const task = await createTask('Release');
    await rebuild();

    await patch(task, { title: 'Ship', blockedReason: 'No certificate' });
    expect(await rebuild()).toEqual([
      `${task.key} · Ship · To do\nBlocked: No certificate\nAbout Release.`,
    ]);

    const moved = await api('POST', `/tasks/${task.key}/move`, {
      version: await version(task.id),
      toColumnId: doneColumnId,
      beforeId: null,
      afterId: null,
    });
    expect(moved.status).toBe(200);
    await rebuild();
    const [chunk, ...more] = await chunks();
    expect(more).toEqual([]);
    expect(chunk!.content).toContain(' · Ship · Done\n');
  });

  it('writes no event and makes no call for what is not in its text', async () => {
    const task = await createTask('Release');
    await rebuild();
    fake.requests.length = 0;

    await patch(task, { priority: 'HIGH', assigneeId: DEFAULT_AUTHOR_ID });
    expect(await events()).toEqual([]);
    // A job that runs again all the same: the text is in the index.
    expect(await job({ taskId: task.id })).toMatchObject({ counts: { unchanged: 1 } });
    expect(fake.requests).toEqual([]);
  });

  it('gives one call for two updates in a row', async () => {
    const task = await createTask('Release');
    await rebuild();

    await patch(task, { title: 'Ship' });
    await patch(task, { title: 'Ship it' });
    expect(await rebuild()).toHaveLength(1);
  });

  it(
    'waits for a change that is under way, and never stores the older text',
    async () => {
      const task = await createTask('Release');
      await stand.prisma.outbox.deleteMany();
      let commit!: () => void;
      const held = new Promise<void>((resolve) => (commit = resolve));
      let locked!: (pid: number) => void;
      const holder = new Promise<number>((resolve) => (locked = resolve));
      const change = stand.prisma.$transaction(
        async (tx) => {
          await tx.task.update({ where: { id: task.id }, data: { title: 'Ship' } });
          const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
          locked(pid);
          await held;
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );
      const pid = await holder;
      const run = job({ taskId: task.id });
      try {
        await waitFor(async () => {
          const waiting = await stand.prisma.$queryRaw<{ pid: number }[]>`
            SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
          expect(waiting).toHaveLength(1);
        });
      } finally {
        commit();
        await Promise.allSettled([change, run]);
      }

      await expect(run).resolves.toMatchObject({ outcome: 'DONE', counts: { stale: 1 } });
      expect((await chunks()).map(({ content }) => content)).toEqual([
        expect.stringContaining(' · Ship · '),
      ]);
    },
    caseTimeout(1),
  );

  it('goes with its project', async () => {
    await createTask('Release');
    await rebuild();
    expect(await chunks()).toHaveLength(1);

    // What a project deletion has to remove first; the product has no such route yet.
    await stand.prisma.task.deleteMany({ where: { projectId: f.projectId } });
    await stand.prisma.channel.deleteMany({ where: { projectId: f.projectId } });
    expect(await chunks()).toHaveLength(1);
    await stand.prisma.project.delete({ where: { id: f.projectId } });

    expect(await chunks()).toEqual([]);
  });
});

describe('who finds a task (UL-391)', () => {
  it('is a member of its project, and nobody else', async () => {
    const insider = await member(f);
    const admin = await member(f, { project: false });
    await stand.prisma.workspaceMember.updateMany({
      where: { userId: admin, workspaceId: f.workspaceId },
      data: { role: 'ADMIN' },
    });
    const elsewhere = await member(await fixture());
    const task = await createTask('Release');
    await rebuild();
    const sources = new AiTaskSources(new AiSourcesRepository(prisma()), app().get(AccessService));
    const read = async (userId: string) =>
      (await sources.read({ userId, workspaceId: f.workspaceId }, [task.id])).map(
        ({ ref }) => ref.id,
      );

    // By words too: the task key alone.
    expect(await found(insider, task.key)).toEqual([task.id]);
    expect(await read(insider)).toEqual([task.id]);
    for (const userId of [admin, elsewhere]) {
      expect(await found(userId, task.key)).toEqual([]);
      expect(await read(userId)).toEqual([]);
    }
  });

  it('by its key, through the text branch', async () => {
    const task = await createTask('Release');
    await createTask('Other work');
    await rebuild();
    const repository = new AiRetrievalRepository(prisma());

    const hits = await repository.findByText({
      workspaceId: f.workspaceId,
      model: embedder.model!,
      channelIds: [],
      projectIds: [f.projectId],
      text: `what about ${task.key}?`,
    });

    expect(hits[0]).toMatchObject({ sourceType: 'TASK', sourceId: task.id, matchesText: true });
  });
});

// UL-392: decisions and standup answers are in the AI search index, and only who may read them finds
// them. The routes write the events. Real Postgres and Redis, a fake embeddings server. No worker runs
// here: a job runs only where a test calls `job`.
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { StandupAnswerSchema } from '@app/contracts';
import { AccessService } from '../../src/core/access/access.service.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { AiEmbedder } from '../../src/modules/ai/ai-embedder.js';
import { AiSourcesRepository } from '../../src/modules/ai/ai-sources.repository.js';
import { AiChunkRepository } from '../../src/modules/ai/index/ai-chunk.repository.js';
import type { AiIndexResult } from '../../src/modules/ai/index/ai-index-job.js';
import { AiIndexProcessor } from '../../src/modules/ai/index/ai-index.processor.js';
import { ChannelIndexHandler } from '../../src/modules/ai/index/channel-index.handler.js';
import { DecisionIndexHandler } from '../../src/modules/ai/index/decision-index.handler.js';
import { StandupAnswerIndexHandler } from '../../src/modules/ai/index/standup-answer-index.handler.js';
import { ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { AiRetrievalRepository } from '../../src/modules/ai/retrieval/ai-retrieval.repository.js';
import { AiRetrievalService } from '../../src/modules/ai/retrieval/ai-retrieval.service.js';
import { AiDecisionSources } from '../../src/modules/ai/sources/ai-decision-sources.js';
import { AiMessageSources } from '../../src/modules/ai/sources/ai-message-sources.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { StandupRunRepository } from '../../src/modules/standups/standup-run.repository.js';
import { FakeEmbeddings } from '../fixtures/fake-embeddings.js';
import { authorization, deleteReply, patchReply, postReply } from './support/http.js';
import { type SearchFixture, searchHelpers } from './support/search.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  rateLimits: NO_RATE_LIMITS,
});
const { fixture, member, send } = searchHelpers(stand);
const fake = new FakeEmbeddings();
const app = () => stand.apps[0]!;
const prisma = () => stand.prisma as unknown as PrismaService;

let gate: ProviderGate;
let embedder: AiEmbedder;
let f: SearchFixture;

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
});
afterEach(() => {
  gate.onApplicationShutdown();
});

type Data = Record<string, string>;
type JobName = 'reindex-decision' | 'reindex-standup-answer' | 'reindex-channel';

function job(name: JobName, data: Data): Promise<AiIndexResult> {
  const chunkRepository = new AiChunkRepository(prisma());
  const processor = new AiIndexProcessor(
    [
      new DecisionIndexHandler(chunkRepository, embedder),
      new StandupAnswerIndexHandler(chunkRepository, embedder),
      new ChannelIndexHandler(chunkRepository, embedder),
    ],
    embedder,
    settingsStub(),
    new MetricsService(),
    gate,
  );
  const fakeJob = { name, data, updateData: () => Promise.resolve() };
  return processor.process(fakeJob as unknown as Job<Data>);
}

const JOBS = {
  'ai.index.decision': 'reindex-decision',
  'ai.index.standup_answer': 'reindex-standup-answer',
} as const;

const events = async (type: keyof typeof JOBS) => {
  const rows = await stand.prisma.outbox.findMany({ where: { type } });
  return rows.map(({ payload }) => payload as Data);
};

/** Runs the jobs of the events of `type` written since the last call; returns what they sent. */
async function rebuild(type: keyof typeof JOBS): Promise<string[]> {
  const written = await events(type);
  await stand.prisma.outbox.deleteMany();
  fake.requests.length = 0;
  for (const data of written) await job(JOBS[type], data);
  return fake.inputs.flat();
}

const chunks = (sourceType: 'DECISION' | 'STANDUP_ANSWER') =>
  stand.prisma.aiChunk.findMany({ where: { sourceType } });

async function api(method: string, path: string, body: object, userId = DEFAULT_AUTHOR_ID) {
  const { key } = await stand.prisma.project.findUniqueOrThrow({ where: { id: f.projectId } });
  return fetch(`${await app().getUrl()}/api/workspaces/${f.slug}/projects/${key}${path}`, {
    method,
    headers: {
      authorization: await authorization(app(), userId),
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

/** What this user's question about the whole workspace finds of one type. */
async function found(userId: string, sourceType: string, question: string): Promise<string[]> {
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
  return hits.filter((hit) => hit.sourceType === sourceType).map(({ sourceId }) => sourceId);
}

async function createDecision(title: string): Promise<string> {
  const source = await send(f.publicChannelId, `Let us talk about ${title}`);
  const response = await api('POST', '/decisions', {
    title,
    body: `Because of ${title}.`,
    sourceMessageId: source.id,
  });
  expect(response.status).toBe(201);
  return (await stand.prisma.decision.findFirstOrThrow({ where: { title } })).id;
}

describe('a decision in the index (UL-392)', () => {
  it('has a chunk with its project and no channel, kept when its message is gone', async () => {
    const id = await createDecision('Postgres');
    expect(await events('ai.index.decision')).toEqual([{ decisionId: id }]);

    const sent = await rebuild('ai.index.decision');

    expect(sent).toEqual(['Decision · Postgres · ACCEPTED\nBecause of Postgres.']);
    expect(await chunks('DECISION')).toEqual([
      expect.objectContaining({
        sourceId: id,
        part: 0,
        workspaceId: f.workspaceId,
        projectId: f.projectId,
        channelId: null,
        messageIds: [],
        content: sent[0],
      }),
    ]);
  });

  it('has nothing of the thread it was saved from (UL-378)', async () => {
    const root = await send(f.publicChannelId, 'Let us talk about stores');
    const response = await api('POST', '/decisions', {
      title: 'Postgres',
      body: 'We know it.',
      sourceThreadRootId: root.id,
    });
    expect(response.status).toBe(201);

    expect(await rebuild('ai.index.decision')).toEqual([
      'Decision · Postgres · ACCEPTED\nWe know it.',
    ]);
    expect(await chunks('DECISION')).toEqual([
      expect.objectContaining({ channelId: null, messageIds: [] }),
    ]);
  });

  it('says SUPERSEDED once it is replaced, next to the new one', async () => {
    const old = await createDecision('Postgres');
    await rebuild('ai.index.decision');

    const response = await api('POST', `/decisions/${old}/supersede`, {
      title: 'Another store',
      body: 'why',
      reason: 'It grew.',
    });
    expect(response.status).toBe(201);
    expect(await events('ai.index.decision')).toHaveLength(2);
    await rebuild('ai.index.decision');

    expect((await chunks('DECISION')).map(({ content }) => content).sort()).toEqual([
      'Decision · Another store · ACCEPTED\nwhy\n\nReplaces an earlier decision: It grew.',
      'Decision · Postgres · SUPERSEDED\nBecause of Postgres.',
    ]);
  });

  it('is found by a member of its project, not by a workspace admin outside it', async () => {
    const insider = await member(f);
    const admin = await member(f, { project: false });
    await stand.prisma.workspaceMember.updateMany({
      where: { userId: admin, workspaceId: f.workspaceId },
      data: { role: 'ADMIN' },
    });
    const id = await createDecision('Postgres');
    await rebuild('ai.index.decision');
    const sources = new AiDecisionSources(
      new AiSourcesRepository(prisma()),
      app().get(AccessService),
    );
    const read = async (userId: string) =>
      (await sources.read({ userId, workspaceId: f.workspaceId }, [id])).map(({ ref }) => ref.id);

    expect(await found(insider, 'DECISION', 'Postgres')).toEqual([id]);
    expect(await read(insider)).toEqual([id]);
    expect(await found(admin, 'DECISION', 'Postgres')).toEqual([]);
    expect(await read(admin)).toEqual([]);
  });

  it(
    'waits for a replacement that is under way, and never stores the older status',
    async () => {
      const id = await createDecision('Postgres');
      await stand.prisma.outbox.deleteMany();
      let commit!: () => void;
      const held = new Promise<void>((resolve) => (commit = resolve));
      let locked!: (pid: number) => void;
      const holder = new Promise<number>((resolve) => (locked = resolve));
      const change = stand.prisma.$transaction(
        async (tx) => {
          await tx.decision.update({ where: { id }, data: { status: 'SUPERSEDED' } });
          const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
          locked(pid);
          await held;
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );
      const pid = await holder;
      const run = job('reindex-decision', { decisionId: id });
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
      expect((await chunks('DECISION')).map(({ content }) => content)).toEqual([
        expect.stringContaining(' · SUPERSEDED\n'),
      ]);
    },
    caseTimeout(1),
  );
});

const DAY = '2026-12-10';

/** A standup of two questions in the public channel of the fixture, the day of 10 December open. */
async function standup() {
  await stand.prisma.projectMember.updateMany({
    where: { projectId: f.projectId, userId: DEFAULT_AUTHOR_ID },
    data: { role: 'ADMIN' },
  });
  const saved = await api('PUT', '/standup', {
    channelId: f.publicChannelId,
    questions: [{ text: 'What did you do?' }, { text: 'What is blocking you?' }],
    localTime: '09:00',
    days: [1, 2, 3, 4, 5, 6, 7],
    tz: 'UTC',
    enabled: true,
  });
  expect(saved.status).toBe(200);
  const config = await stand.prisma.standupConfig.findUniqueOrThrow({
    where: { projectId: f.projectId },
  });
  await new StandupRunRepository(prisma()).openRun(config.id, new Date(`${DAY}T09:00:00.000Z`));
  const run = await stand.prisma.standupRun.findFirstOrThrow({ where: { configId: config.id } });
  const [, blocked] = run.questions as { id: string }[];
  return { rootId: run.threadRootId!, blocked: blocked!.id };
}

async function answer(
  questionId: string,
  text: string,
  base: { messageId: string; version: number } | null = null,
) {
  const response = await api('PUT', `/standup/runs/${DAY}/answer`, {
    answers: [{ questionId, text }],
    base,
  });
  expect(response.status).toBe(200);
  return StandupAnswerSchema.parse(await response.json());
}

/** Every row that names the reply, whatever its type. */
const rowsOf = (messageId: string) =>
  stand.prisma.aiChunk.findMany({ where: { messageIds: { has: messageId } } });

describe('a standup answer in the index (UL-392)', () => {
  it('is exactly one row, of its channel and project: no window and no thread block', async () => {
    const { rootId, blocked } = await standup();
    const sent = await answer(blocked, 'The certificate');
    expect(await events('ai.index.standup_answer')).toEqual([{ messageId: sent.messageId }]);
    // A reply of a person in the same thread, so that there is a thread block next to the answer.
    await postReply(app(), f.publicChannelId, rootId, 'I can help');

    await rebuild('ai.index.standup_answer');
    await job('reindex-channel', { channelId: f.publicChannelId });

    expect(await rowsOf(sent.messageId)).toEqual([
      expect.objectContaining({
        sourceType: 'STANDUP_ANSWER',
        channelId: f.publicChannelId,
        projectId: f.projectId,
        messageIds: [sent.messageId],
        content: expect.stringMatching(
          new RegExp(`^Standup ${DAY} · [^\\n]+\\n[\\s\\S]*The certificate`),
        ) as string,
      }),
    ]);
    const others = await stand.prisma.aiChunk.findMany({
      where: { sourceType: { not: 'STANDUP_ANSWER' } },
    });
    expect(others.length).toBeGreaterThan(0);
    expect(others.filter(({ content }) => content.includes('The certificate'))).toEqual([]);
  });

  it('follows a second send and an edit in the thread, without the old text meanwhile', async () => {
    const { rootId, blocked } = await standup();
    const first = await answer(blocked, 'The certificate');
    await rebuild('ai.index.standup_answer');

    const second = await answer(blocked, 'The vendor', {
      messageId: first.messageId,
      version: first.version,
    });
    expect(await chunks('STANDUP_ANSWER')).toEqual([]);
    await rebuild('ai.index.standup_answer');
    expect((await chunks('STANDUP_ANSWER')).map(({ content }) => content)).toEqual([
      expect.stringContaining('The vendor'),
    ]);

    const edited = await patchReply(
      app(),
      f.publicChannelId,
      rootId,
      second.messageId,
      'Nothing blocks me now',
      second.version,
    );
    expect(edited.status).toBe(200);
    expect(await chunks('STANDUP_ANSWER')).toEqual([]);
    await rebuild('ai.index.standup_answer');
    expect((await chunks('STANDUP_ANSWER')).map(({ content }) => content)).toEqual([
      expect.stringContaining('Nothing blocks me now'),
    ]);
  });

  it('leaves no row once its reply is deleted, with no worker running', async () => {
    const { rootId, blocked } = await standup();
    const sent = await answer(blocked, 'The certificate');
    await rebuild('ai.index.standup_answer');
    expect(await rowsOf(sent.messageId)).toHaveLength(1);

    const deleted = await deleteReply(app(), f.publicChannelId, rootId, sent.messageId);
    expect(deleted.status).toBe(200);

    expect(await rowsOf(sent.messageId)).toEqual([]);
    await expect(
      job('reindex-standup-answer', { messageId: sent.messageId }),
    ).resolves.toMatchObject({ outcome: 'SKIPPED' });
  });

  it('is found and read only by readers of its channel', async () => {
    const insider = await member(f);
    const outsider = await member(f);
    const { blocked } = await standup();
    const sent = await answer(blocked, 'The certificate');
    await rebuild('ai.index.standup_answer');
    const [row] = await chunks('STANDUP_ANSWER');
    const sources = new AiMessageSources(
      new AiSourcesRepository(prisma()),
      app().get(AccessService),
    );
    const read = async (userId: string) =>
      (await sources.read({ userId, workspaceId: f.workspaceId }, [sent.messageId])).length;
    expect(await found(outsider, 'STANDUP_ANSWER', 'certificate')).toEqual([row!.sourceId]);

    // The channel becomes private, with one of them in it.
    await stand.prisma.channel.update({
      where: { id: f.publicChannelId },
      data: {
        type: 'PRIVATE',
        members: { create: { userId: insider, role: 'MEMBER' } },
      },
    });

    expect(await found(insider, 'STANDUP_ANSWER', 'certificate')).toEqual([row!.sourceId]);
    expect(await read(insider)).toBe(1);
    expect(await found(outsider, 'STANDUP_ANSWER', 'certificate')).toEqual([]);
    expect(await read(outsider)).toBe(0);
  });
});

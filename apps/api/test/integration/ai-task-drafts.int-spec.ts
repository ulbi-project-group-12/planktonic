// Task drafts from a thread (UL-409) on real Postgres and Redis, with the worker's own handler and
// AiProvider against a fake OpenAI-compatible server. Run with `pnpm test:integration`.
//
// A TASKS request over a thread ends with a draft whose assignees are members of the project, and
// writes nothing else to the database. A thread the author cannot read is refused at POST; access
// lost while the request waited ends it before anything reaches the provider, which records every
// request it gets. What the draft cites is checked again on every read.
import { ownProvidersStub } from '../../src/modules/ai/ai-own-provider.testing.js';
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { Job, Queue } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AI_TASK_DRAFTS_MAX, AiRequest, mentionToken } from '@app/contracts';
import { AccessService } from '../../src/core/access/access.service.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import type { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { AiCancelBus } from '../../src/modules/ai/ai-cancel.bus.js';
import { AiGenerateProcessor } from '../../src/modules/ai/ai-generate.processor.js';
import type { AiModelBreaker } from '../../src/modules/ai/ai-model-breaker.js';
import { AiModelChain } from '../../src/modules/ai/ai-model-chain.js';
import { AiModelChainRepository } from '../../src/modules/ai/ai-model-chain.repository.js';
import type { AiGenerateJob } from '../../src/modules/ai/ai-priority.js';
import { AiProvider } from '../../src/modules/ai/ai-provider.js';
import { AiRequestsRepository } from '../../src/modules/ai/ai-requests.repository.js';
import { AiScopeAccess } from '../../src/modules/ai/ai-scope-access.js';
import { AiSourcesRepository } from '../../src/modules/ai/ai-sources.repository.js';
import { TaskDraftsHandler } from '../../src/modules/ai/handlers/task-drafts.handler.js';
import { AiTokenBudget } from '../../src/modules/ai/ai-token-budget.js';
import { noModelRests } from '../../src/modules/ai/ai-model-rest.testing.js';
import { ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { exactAiRequest } from './support/ai-request.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

/** The bodies the fake provider got, and what it answers: JSON content, or nothing at all. */
const sent: string[] = [];
let answer: string | null = null;
/** Runs once a request has arrived, before the answer goes back. */
let onSent: () => Promise<unknown> = () => Promise.resolve();
let server: Server;
let baseURL = '';

beforeAll(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      sent.push(Buffer.concat(chunks).toString('utf8'));
      if (answer === null) return;
      const body = JSON.stringify({
        id: 'chatcmpl-int',
        object: 'chat.completion',
        created: 0,
        model: 'fake-model',
        choices: [
          { index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 70, completion_tokens: 30, total_tokens: 100 },
      });
      onSent().then(
        () => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(body);
        },
        () => {
          response.destroy();
        },
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const buses: AiCancelBus[] = [];

beforeEach(() => {
  sent.length = 0;
  answer = null;
  onSent = () => Promise.resolve();
});

afterEach(() => {
  for (const bus of buses.splice(0)) bus.onApplicationShutdown();
});

/** The worker's processor with the handler it registers; `onAcquire` runs as a slot is taken. */
function worker({ onAcquire }: { onAcquire?: () => Promise<unknown> } = {}): AiGenerateProcessor {
  const app = stand.apps[0]!;
  const prisma = stand.prisma as unknown as PrismaService;
  const repository = new AiRequestsRepository(prisma);
  const gate = app.get(ProviderGate);
  const provider = new AiProvider(
    { baseURL, apiKey: 'int-test-key', defaultModel: 'fake-model' },
    onAcquire
      ? ({
          acquire: async (...args: Parameters<ProviderGate['acquire']>) => {
            const slot = await gate.acquire(...args);
            await onAcquire();
            return slot;
          },
        } as unknown as ProviderGate)
      : gate,
  );
  // No model is switched on here: the chain asks the env model alone, and its breaker nothing.
  const chain = new AiModelChain(
    provider,
    new AiModelChainRepository(prisma, app.get(ConfigService)),
    undefined as unknown as AiModelBreaker,
    ownProvidersStub(),
  );
  const bus = new AiCancelBus(app.get(ConfigService));
  buses.push(bus);
  return new AiGenerateProcessor(
    repository,
    new AiScopeAccess(repository, app.get(AccessService)),
    { publish: () => undefined } as unknown as RealtimePublisher,
    bus,
    [new TaskDraftsHandler(new AiSourcesRepository(prisma), chain)],
    gate,
    new MetricsService(),
    app.get(SettingsService),
    app.get(AiTokenBudget),
    noModelRests,
  );
}

function job(requestId: string): Job<AiGenerateJob> {
  return {
    data: { requestId },
    attemptsMade: 0,
    opts: { attempts: 2 },
  } as unknown as Job<AiGenerateJob>;
}

async function user(name: string, deactivatedAt: Date | null = null): Promise<string> {
  const { id } = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${name}-${randomUUID().slice(0, 8)}@users.invalid`,
      passwordHash: '!',
      deactivatedAt,
    },
    select: { id: true },
  });
  return id;
}

/**
 * Project WEB of the seeded author and `colleague`, with a thread in its channel. `deactivated` is
 * a project member whose account is off; `outsider` belongs to the workspace only.
 */
async function team() {
  const slug = `ul409-${randomUUID().slice(0, 8)}`;
  const colleague = await user('colleague');
  const deactivated = await user('deactivated', new Date());
  const outsider = await user('outsider');
  const members = [DEFAULT_AUTHOR_ID, colleague, deactivated].map((userId) => ({
    userId,
    role: 'MEMBER' as const,
  }));
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: [...members, { userId: outsider, role: 'MEMBER' }] },
      projects: { create: { key: 'WEB', name: 'Website', members: { create: members } } },
    },
    include: { projects: { select: { id: true } } },
  });
  const channel = await stand.prisma.channel.create({
    data: {
      type: 'PUBLIC',
      name: 'general',
      createdById: DEFAULT_AUTHOR_ID,
      workspaceId: workspace.id,
      projectId: workspace.projects[0]!.id,
    },
    select: { id: true },
  });
  const rootId = await message(channel.id, 'Root: the launch slips');
  const replyId = await message(channel.id, `Reply: ${mentionToken(colleague)} fix the build`, {
    rootId,
    threadSeq: 1,
  });
  return { slug, channelId: channel.id, rootId, replyId, colleague, deactivated, outsider };
}

async function message(
  channelId: string,
  body: string,
  reply?: { rootId: string; threadSeq: number },
): Promise<string> {
  const { id } = await stand.prisma.message.create({
    data: {
      channelId,
      authorId: DEFAULT_AUTHOR_ID,
      clientMsgId: randomUUIDv7(),
      body,
      bodyText: body,
      ...(reply ? { parentId: reply.rootId, threadSeq: reply.threadSeq } : { seq: 1n }),
    },
    select: { id: true },
  });
  return id;
}

function thread({ slug, channelId, rootId }: { slug: string; channelId: string; rootId: string }) {
  return { type: 'THREAD', workspaceSlug: slug, channelId, rootMessageId: rootId };
}

async function call(method: string, path: string, userId: string, json?: unknown) {
  const app = stand.apps[0]!;
  const response = await fetch(`${await app.getUrl()}/api/ai/requests${path}`, {
    method,
    headers: {
      authorization: await authorization(app, userId),
      ...(json === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: response.status, body: await response.json() };
}

const post = (scope: object, userId = DEFAULT_AUTHOR_ID, kind = 'TASKS') =>
  call('POST', '', userId, { kind, scope, clientRequestId: randomUUID() });

async function create(scope: object, kind = 'TASKS'): Promise<string> {
  const response = await post(scope, DEFAULT_AUTHOR_ID, kind);
  expect(response.status).toBe(201);
  return AiRequest.parse(response.body).id;
}

async function read(requestId: string): Promise<AiRequest> {
  return exactAiRequest((await call('GET', `/${requestId}`, DEFAULT_AUTHOR_ID)).body);
}

/** `take` takes the right to read away and returns what gives it back. */
async function expectHidden(
  requestId: string,
  take: () => Promise<() => Promise<unknown>>,
): Promise<void> {
  const before = await read(requestId);
  const giveBack = await take();
  expect(await read(requestId)).toEqual({ ...before, result: null });
  await giveBack();
  expect(await read(requestId)).toEqual(before);
}

async function expectNothingStored(): Promise<void> {
  expect(await stand.prisma.aiRequest.count()).toBe(0);
  const counts = await stand.apps[0]!.get<Queue>(getQueueToken(QUEUES.aiGenerate)).getJobCounts();
  expect(Object.values(counts).reduce((sum, count) => sum + count, 0)).toBe(0);
}

/** The row count of every table but the requests' own. */
async function rowCounts(): Promise<Record<string, number>> {
  const tables = await stand.prisma.$queryRaw<{ name: string }[]>`
    SELECT table_name::text AS name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'ai_requests'
    ORDER BY table_name`;
  const counts: Record<string, number> = {};
  for (const { name } of tables) {
    const [row] = await stand.prisma.$queryRawUnsafe<{ count: number }[]>(
      `SELECT count(*)::int AS count FROM "${name}"`,
    );
    counts[name] = row!.count;
  }
  return counts;
}

const task = (assigneeId: string | null, sources: number[] = [2]) => ({
  title: 'Fix the build',
  description: 'It blocks the launch.',
  assigneeId,
  sources,
});

const draft = (tasks: object[]) => JSON.stringify({ summary: 'The launch slips.', tasks });

describe('a TASKS request over a thread (UL-409)', () => {
  it('stores a draft with assignees of the project only, and writes to no other table', async () => {
    const stage = await team();
    const requestId = await create(thread(stage));
    answer = draft([
      task(stage.colleague),
      ...[stage.deactivated, stage.outsider, randomUUID(), 'colleague'].map((id) => task(id)),
    ]);
    const before = await rowCounts();
    expect(before).toMatchObject({ tasks: 0, task_events: 0, messages: 2 });

    expect(await worker().process(job(requestId))).toBe('DONE');

    expect(await rowCounts()).toEqual(before);
    const { status, result } = await read(requestId);
    expect(status).toBe('DONE');
    expect(result).toMatchObject({ text: 'The launch slips.', sufficient: true });
    expect(result?.taskDrafts?.map(({ assigneeId }) => assigneeId)).toEqual([
      stage.colleague,
      null,
      null,
      null,
      null,
    ]);
    // Only people the task could go to were offered to the model.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(stage.colleague);
    expect(sent[0]).toContain('@colleague fix the build');
    expect(sent[0]).not.toContain(stage.deactivated);
    expect(sent[0]).not.toContain(stage.outsider);
    expect(JSON.parse(sent[0]!)).not.toHaveProperty('tools');
  });

  it('keeps ten of forty tasks', async () => {
    const requestId = await create(thread(await team()));
    answer = draft(Array.from({ length: 40 }, () => task(null)));

    expect(await worker().process(job(requestId))).toBe('DONE');
    expect((await read(requestId)).result?.taskDrafts).toHaveLength(AI_TASK_DRAFTS_MAX);
  });

  it.each([
    ['no JSON', 'Sure! Here are the tasks'],
    ['another shape', JSON.stringify({ tasks: [{ title: 'Fix the build' }] })],
  ])('ends in ERROR without a partial draft on %s', async (_name, content) => {
    const requestId = await create(thread(await team()));
    answer = content;

    expect(await worker().process(job(requestId))).toBe('ERROR');
    expect(await read(requestId)).toMatchObject({
      status: 'ERROR',
      result: null,
      error: { code: 'ai.generation_failed' },
    });
  });

  it('sends the thread as it is when the job runs: no deleted text, the edited one', async () => {
    const stage = await team();
    const deletedId = await message(stage.channelId, 'Reply: a secret', {
      rootId: stage.rootId,
      threadSeq: 2,
    });
    const requestId = await create(thread(stage));
    // The text is left in place to prove that the tombstone alone keeps it out.
    await stand.prisma.message.update({
      where: { id: deletedId },
      data: { deletedAt: new Date() },
    });
    await stand.prisma.message.update({
      where: { id: stage.replyId },
      data: { body: 'Reply: ship it on Friday' },
    });
    answer = draft([]);

    expect(await worker().process(job(requestId))).toBe('DONE');
    expect(sent[0]).toContain('ship it on Friday');
    expect(sent[0]).not.toContain('fix the build');
    expect(sent[0]).not.toContain('a secret');
    expect((await read(requestId)).result).toMatchObject({ sufficient: false, taskDrafts: [] });
  });

  it('leaves a kind without a handler as it was: ERROR, no model call', async () => {
    const requestId = await create(thread(await team()), 'DECISION');

    expect(await worker().process(job(requestId))).toBe('ERROR');
    expect(sent).toHaveLength(0);
  });
});

describe('access to the thread of a TASKS request', () => {
  it('refuses a thread the user cannot read and queues nothing', async () => {
    const stage = await team();

    const outsider = await post(thread(stage), stage.outsider);
    expect(outsider.status).toBe(404);
    expect(outsider.body).toMatchObject({ code: 'channel.not_found' });
    expect((await post(thread(stage), await user('stranger'))).status).toBe(404);
    await expectNothingStored();
  });

  it('answers 400 for any other scope and for a thread outside a project', async () => {
    const { slug, channelId, colleague } = await team();
    const { workspaceId } = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: channelId },
      select: { workspaceId: true },
    });
    const dm = await stand.prisma.channel.create({
      data: {
        type: 'DM',
        createdById: DEFAULT_AUTHOR_ID,
        workspaceId,
        dmKey: [DEFAULT_AUTHOR_ID, colleague].sort().join(':'),
        members: {
          create: [
            { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' },
            { userId: colleague, role: 'MEMBER' },
          ],
        },
      },
      select: { id: true },
    });
    const dmRoot = await message(dm.id, 'Between us');

    for (const scope of [
      { type: 'WORKSPACE', workspaceSlug: slug },
      { type: 'PROJECT', workspaceSlug: slug, projectKey: 'WEB' },
      { type: 'CHANNEL', workspaceSlug: slug, channelId },
      thread({ slug, channelId: dm.id, rootId: dmRoot }),
    ]) {
      const response = await post(scope);
      expect(response.status, scope.type).toBe(400);
      expect(response.body).toMatchObject({
        code: 'validation.failed',
        issues: [{ path: 'scope', code: 'validation.invalid_value' }],
      });
    }
    await expectNothingStored();
  });

  it('sends nothing to the provider when the author lost access while the job waited', async () => {
    const requestId = await create(thread(await team()));
    await stand.prisma.projectMember.deleteMany({ where: { userId: DEFAULT_AUTHOR_ID } });

    expect(await worker().process(job(requestId))).toBe('ERROR');
    expect(sent).toHaveLength(0);
    expect(await read(requestId)).toMatchObject({ status: 'ERROR', result: null });
  });

  it('checks what the draft cites on every read', async () => {
    const stage = await team();
    const requestId = await create(thread(stage));
    answer = draft([task(null, [1, 2, 7])]);
    expect(await worker().process(job(requestId))).toBe('DONE');

    const channel = `/workspaces/${stage.slug}/channels/${stage.channelId}`;
    expect((await read(requestId)).result?.citations).toMatchObject([
      { n: 1, state: 'AVAILABLE', url: `${channel}?message=${stage.rootId}` },
      {
        n: 2,
        state: 'AVAILABLE',
        url: `${channel}?message=${stage.replyId}&thread=${stage.rootId}`,
      },
    ]);
    // The row itself keeps no text of the messages.
    const row = await stand.prisma.aiRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(JSON.stringify(row.result)).not.toContain('Root: the launch slips');

    await stand.prisma.message.update({
      where: { id: stage.replyId },
      data: { deletedAt: new Date() },
    });
    expect((await read(requestId)).result?.citations).toMatchObject([
      { n: 1, state: 'AVAILABLE' },
      { n: 2, state: 'DELETED' },
    ]);
  });

  it('hides the answer and the drafts while the author cannot read the thread', async () => {
    const stage = await team();
    const requestId = await create(thread(stage));
    // Cites nothing, so only the check of the thread itself can hide it.
    answer = draft([task(null, [])]);
    expect(await worker().process(job(requestId))).toBe('DONE');
    expect((await read(requestId)).result?.taskDrafts).toHaveLength(1);

    await expectHidden(requestId, async () => {
      const where = { userId: DEFAULT_AUTHOR_ID };
      const membership = await stand.prisma.projectMember.findFirstOrThrow({ where });
      await stand.prisma.projectMember.deleteMany({ where });
      return () => stand.prisma.projectMember.create({ data: membership });
    });
    await expectHidden(requestId, async () => {
      const where = { userId: DEFAULT_AUTHOR_ID };
      const membership = await stand.prisma.workspaceMember.findFirstOrThrow({ where });
      await stand.prisma.workspaceMember.deleteMany({ where });
      return () => stand.prisma.workspaceMember.create({ data: membership });
    });
    await expectHidden(requestId, async () => {
      const where = { id: stage.rootId };
      await stand.prisma.message.update({ where, data: { deletedAt: new Date() } });
      return () => stand.prisma.message.update({ where, data: { deletedAt: null } });
    });
  });

  it('hides them from the first read when access was lost during the model call', async () => {
    const requestId = await create(thread(await team()));
    answer = draft([task(null, [1])]);
    onSent = () => stand.prisma.projectMember.deleteMany({ where: { userId: DEFAULT_AUTHOR_ID } });

    expect(await worker().process(job(requestId))).toBe('DONE');
    expect(sent).toHaveLength(1);
    expect(await read(requestId)).toMatchObject({ status: 'DONE', result: null });
  });

  it('sends nothing when access is lost between the start of the run and the call', async () => {
    const requestId = await create(thread(await team()));
    answer = draft([task(null)]);
    const processor = worker({
      onAcquire: () =>
        stand.prisma.projectMember.deleteMany({ where: { userId: DEFAULT_AUTHOR_ID } }),
    });

    expect(await processor.process(job(requestId))).toBe('ERROR');
    expect(sent).toHaveLength(0);
    expect(await read(requestId)).toMatchObject({
      status: 'ERROR',
      error: { code: 'ai.generation_failed' },
    });
  });
});

describe('cancelling a running TASKS request', () => {
  it('aborts the provider call and stores no draft', async () => {
    const requestId = await create(thread(await team()));
    const processor = worker();
    await processor.onApplicationBootstrap();

    // `answer` is null: the provider takes the request and never replies.
    const outcome = processor.process(job(requestId));
    await waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect((await call('POST', `/${requestId}/cancel`, DEFAULT_AUTHOR_ID)).status).toBe(200);

    expect(await outcome).toBe('CANCELLED');
    expect(await read(requestId)).toMatchObject({ status: 'CANCELLED', result: null });
  });
});

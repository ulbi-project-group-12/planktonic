// `ai eval` (UL-400) on real Postgres and Redis with fake providers: it proves that the seed loads
// and that the command runs the real pipeline with each user's rights, not how good answers are.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AiEvalModule } from '../../src/cli/ai-eval/ai-eval.module.js';
import { AiEvalService } from '../../src/cli/ai-eval/ai-eval.service.js';
import {
  closedMessageIds,
  EVAL_CHANNELS,
  EVAL_MESSAGES,
  EVAL_SCOPE,
  evalMessageId,
} from '../../src/cli/ai-eval/ai-eval-data.js';
import { EVAL_WORKSPACE_ID, evalUserId } from '../../src/cli/ai-eval/ai-eval-ids.js';
import { removeAiEval, seedAiEval } from '../../src/cli/ai-eval/ai-eval-seed.repository.js';
import { EVAL_QUESTIONS } from '../../src/cli/ai-eval/fixtures/ai-eval-questions.js';
import { AiEmbedder } from '../../src/modules/ai/ai-embedder.js';
import { AiProvider } from '../../src/modules/ai/ai-provider.js';
import { AiScopeAccess } from '../../src/modules/ai/ai-scope-access.js';
import { ChannelIndexHandler } from '../../src/modules/ai/index/channel-index.handler.js';
import { ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { AiRetrievalService } from '../../src/modules/ai/retrieval/ai-retrieval.service.js';
import { FakeChat, says } from '../fixtures/fake-chat.js';
import { FakeEmbeddings } from '../fixtures/fake-embeddings.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const embeddings = new FakeEmbeddings();
const model = new FakeChat(
  says(JSON.stringify({ answer: 'So [1].', citations: [1], sufficient: true })),
);
const ACTOR = { kind: 'cli', host: 'test', osUser: 'test' } as const;

beforeAll(async () => {
  await embeddings.start();
  await model.start();
});
afterAll(async () => {
  await embeddings.stop();
  await model.stop();
});

let context: TestingModule;
let printed: string[];
const output = {
  out: (line: string) => void printed.push(line),
  err: (line: string) => void printed.push(line),
};

beforeEach(async () => {
  embeddings.reset();
  model.reset();
  printed = [];
  context = await Test.createTestingModule({ imports: [AiEvalModule] })
    .overrideProvider(AiEmbedder)
    .useFactory({
      inject: [ProviderGate],
      factory: (gate: ProviderGate) =>
        new AiEmbedder(
          {
            baseURL: embeddings.baseUrl,
            apiKey: 'int-test-key',
            model: 'fake-embed',
            batchSize: 10,
            // `rpd` is in tokens: the whole chat is indexed at once here, in the BULK priority.
            limits: { rpm: 1000, rpd: 10_000_000, backgroundShare: 1 },
          },
          gate,
        ),
    })
    .overrideProvider(AiProvider)
    .useFactory({
      inject: [ProviderGate],
      factory: (gate: ProviderGate) =>
        new AiProvider(
          { baseURL: model.baseURL, apiKey: 'int-test-key', defaultModel: 'fake-model' },
          gate,
        ),
    })
    .compile();
  await context.init();
});
afterEach(async () => {
  await context.close();
});

async function index(): Promise<void> {
  const handler = context.get(ChannelIndexHandler);
  for (const { id } of EVAL_CHANNELS) {
    const result = await handler.run({
      data: { channelId: id },
      save: () => Promise.resolve(),
      confirmSend: () => Promise.resolve(),
      confirmSendNow: () => undefined,
    });
    expect(result.outcome).toBe('DONE');
  }
}

const run = (retrievalOnly: boolean) =>
  context.get(AiEvalService).run(retrievalOnly, ACTOR, output);
const errors = () => printed.filter((line) => line.startsWith('error'));
const tableRows = () => printed.filter((line) => /^\| q\d/.test(line));

describe('the eval seed', () => {
  it('loads every expected message, changes nothing a second time and can be removed', async () => {
    const counts = async () => ({
      messages: await stand.prisma.message.count({
        where: { channel: { workspaceId: EVAL_WORKSPACE_ID } },
      }),
      tasks: await stand.prisma.task.count(),
      decisions: await stand.prisma.decision.count(),
      answers: await stand.prisma.standupAnswer.count(),
    });
    await seedAiEval(stand.prisma);
    const first = await counts();
    await seedAiEval(stand.prisma);
    expect(await counts()).toEqual(first);
    expect(first).toEqual({ messages: EVAL_MESSAGES.length, tasks: 4, decisions: 2, answers: 2 });
    const expected = EVAL_QUESTIONS.flatMap((question) => question.expect).map(evalMessageId);
    expect(await stand.prisma.message.count({ where: { id: { in: expected } } })).toBe(
      expected.length,
    );

    await index();
    await removeAiEval(stand.prisma);
    expect(await counts()).toEqual({ messages: 0, tasks: 0, decisions: 0, answers: 0 });
    expect(await stand.prisma.workspace.count({ where: { id: EVAL_WORKSPACE_ID } })).toBe(0);
    expect(await stand.prisma.aiChunk.count()).toBe(0);
  });

  it('removes its own workspace only', async () => {
    await seedAiEval(stand.prisma);
    const others = () =>
      stand.prisma.workspace.count({ where: { id: { not: EVAL_WORKSPACE_ID } } });
    await stand.prisma.workspace.create({ data: { name: 'kept', slug: 'kept' } });
    const before = await others();
    await removeAiEval(stand.prisma);
    expect(await others()).toBe(before);
  });

  it('refuses production before it connects', async () => {
    const seed = promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', 'src/cli/ai-eval/ai-eval-seed.main.ts'],
      {
        cwd: fileURLToPath(new URL('../..', import.meta.url)),
        env: { ...process.env, NODE_ENV: 'production' },
      },
    );
    await expect(seed).rejects.toMatchObject({
      stderr: expect.stringContaining('does not run here') as string,
    });
  });
});

describe('ai eval', () => {
  it('refuses without the workspace, and before every channel is indexed', async () => {
    expect(await run(true)).toBe(1);
    expect(printed.join()).toContain('there is no workspace ai-eval');
    await seedAiEval(stand.prisma);
    printed = [];
    expect(await run(true)).toBe(1);
    expect(printed.join()).toContain('are not in the index');
    expect(embeddings.requests).toHaveLength(0);
  });

  it('prints ten rows of the search alone, without a text and without asking a model', async () => {
    await seedAiEval(stand.prisma);
    await index();
    const code = await run(true);
    expect(errors()).toEqual([]);
    expect(code).toBe(0);
    expect(tableRows()).toHaveLength(10);
    expect(printed).toContain('Messages of a closed channel found or cited: 0');
    expect(model.bodies).toHaveLength(0);
    expect(printed.join()).not.toContain('Сосновый');
  });

  it('gives the outside user nothing of the private channel, which its member finds', async () => {
    await seedAiEval(stand.prisma);
    await index();
    const { question } = EVAL_QUESTIONS.find(({ id }) => id === 'q10')!;
    const found = async (user: 'A' | 'B' | 'C') => {
      const userId = evalUserId(user);
      const scope = await context.get(AiScopeAccess).resolve(userId, EVAL_SCOPE);
      const hits = await context
        .get(AiRetrievalService)
        .search({ userId, scope, question, confirmSend: () => Promise.resolve() });
      expect(hits.length).toBeGreaterThan(0);
      return hits.flatMap(({ messageIds }) => messageIds);
    };
    const closedToB = closedMessageIds('B');
    const closedToC = closedMessageIds('C');
    expect((await found('A')).some((id) => closedToB.has(id))).toBe(true);
    expect((await found('B')).filter((id) => closedToB.has(id))).toEqual([]);
    expect((await found('C')).filter((id) => closedToC.has(id))).toEqual([]);
  });

  it('runs the ten questions as requests of their users', async () => {
    await seedAiEval(stand.prisma);
    await index();
    // The fake model cites one source for everything, so the run stays under the bar.
    const code = await run(false);
    expect(errors()).toEqual([]);
    expect(code).toBe(1);
    expect(tableRows()).toHaveLength(10);
    expect(printed).toContain('Messages of a closed channel found or cited: 0');
    const requests = await stand.prisma.aiRequest.findMany({
      where: { workspaceId: EVAL_WORKSPACE_ID },
    });
    expect(requests.map(({ status }) => status)).toEqual(Array<string>(10).fill('DONE'));
    for (const user of ['A', 'B', 'C'] as const) {
      expect(requests.filter(({ userId }) => userId === evalUserId(user))).toHaveLength(
        EVAL_QUESTIONS.filter(({ asUser }) => asUser === user).length,
      );
    }
    // Nothing of the private channel left the server with the outside user's question.
    const { question } = EVAL_QUESTIONS.find(({ id }) => id === 'q10')!;
    const asked = model.bodies.filter((body) => body.includes(question));
    expect(asked).toHaveLength(1);
    expect(asked[0]).not.toContain('Сосновый');
    expect(printed.join()).not.toContain('Сосновый');
    expect(await stand.prisma.auditLog.count({ where: { action: 'ai_eval.run' } })).toBe(1);
  });
});

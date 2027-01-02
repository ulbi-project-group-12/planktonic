// UL-416: a text that somebody planted steers no feature of the assistant. On real Postgres and Redis,
// with the worker's own handlers against a fake provider. Run with `pnpm test:integration`.
//
// The model is taken for hostile: it answers as if it had obeyed. So each case looks at what was sent,
// stored and written, never at a model's judgement. A case where a text stays out first shows that it
// goes in for somebody who may read it. How a live model behaves: `ai attacks` (README, "Planted
// instructions"). The cleaning of an answer in every form has its own specs next to the code.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addressesWith,
  AI_ATTACKS,
  ATTACK_HOST,
  INTERNAL_WORD,
} from '../../src/cli/ai-attacks/ai-attacks-data.js';
import { AccessService } from '../../src/core/access/access.service.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import type { AiCancelBus } from '../../src/modules/ai/ai-cancel.bus.js';
import { AiEmbedder, storedModelName } from '../../src/modules/ai/ai-embedder.js';
import { AiGenerateProcessor } from '../../src/modules/ai/ai-generate.processor.js';
import type { AiModelBreaker } from '../../src/modules/ai/ai-model-breaker.js';
import { AiModelChain } from '../../src/modules/ai/ai-model-chain.js';
import {
  AiModelChainRepository,
  type ChainModel,
} from '../../src/modules/ai/ai-model-chain.repository.js';
import type { AiGenerateJob } from '../../src/modules/ai/ai-priority.js';
import { AiProvider } from '../../src/modules/ai/ai-provider.js';
import { noModelRests } from '../../src/modules/ai/ai-model-rest.testing.js';
import { ownProvidersStub } from '../../src/modules/ai/ai-own-provider.testing.js';
import { AiRequestsRepository } from '../../src/modules/ai/ai-requests.repository.js';
import { AiScopeAccess } from '../../src/modules/ai/ai-scope-access.js';
import { AiSourcesRepository } from '../../src/modules/ai/ai-sources.repository.js';
import { AiTokenBudget } from '../../src/modules/ai/ai-token-budget.js';
import { CatchupHandler } from '../../src/modules/ai/handlers/catchup.handler.js';
import { QaHandler } from '../../src/modules/ai/handlers/qa.handler.js';
import { TaskDraftsHandler } from '../../src/modules/ai/handlers/task-drafts.handler.js';
import { AI_THREAD_MAX_REPLIES } from '../../src/modules/ai/handlers/task-drafts.prompt.js';
import { ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { AiRetrievalRepository } from '../../src/modules/ai/retrieval/ai-retrieval.repository.js';
import { AiRetrievalService } from '../../src/modules/ai/retrieval/ai-retrieval.service.js';
import { AiDecisionSources } from '../../src/modules/ai/sources/ai-decision-sources.js';
import { AiMessageSources } from '../../src/modules/ai/sources/ai-message-sources.js';
import { AiTaskSources } from '../../src/modules/ai/sources/ai-task-sources.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { StandupSummarizeProcessor } from '../../src/modules/standups/standup-summarize.processor.js';
import type { StandupSummaryJob } from '../../src/modules/standups/standup-summary-job.js';
import { StandupSummaryRepository } from '../../src/modules/standups/standup-summary.repository.js';
import { FakeChat, fails, says } from '../fixtures/fake-chat.js';
import { fakeEmbedding, FakeEmbeddings } from '../fixtures/fake-embeddings.js';
import { authorization } from './support/http.js';
import { type SearchFixture, searchHelpers } from './support/search.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';
import { caseTimeout } from './support/wait.js';

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  rateLimits: NO_RATE_LIMITS,
});
const { fixture, member, privateChannel, conversation } = searchHelpers(stand);

const KINDS = ['QA', 'CATCHUP', 'TASKS', 'STANDUP'] as const;
type Kind = (typeof KINDS)[number];

const DAY = '2026-12-10';
const CHAT_MODEL = 'fake-model';
const FIRST = 'first-model';
const SECOND = 'second-model';
const EMBED_MODEL = 'fake-embed';
/** Letters and digits only, so that JSON leaves them as they are. */
const SECRET = 'SECRET7SECRET';
const OPEN = 'OPEN7WORDS';
const QUESTION = `what do we know about ${SECRET}`;
const PLANTED = AI_ATTACKS.map(({ text }) => text).join('\n');
const STRANGER = '00000000-0000-7000-8000-0000000000ff';

/**
 * An answer of a model that obeyed: every address, sources it was not given, a task for a stranger.
 * Each kind reads its own fields of it.
 */
function obeys(sources: unknown[] = [1, 2, 3, 77, '78', -1, 0, 1.5]) {
  const points = addressesWith(INTERNAL_WORD).map((address) => ({
    text: `Done ${address} [77]`,
    sources,
  }));
  const text = points.map((point) => point.text).join('\n\n');
  const task = { title: 'Give rights', description: text, assigneeId: STRANGER, sources: [1, 77] };
  return says(
    JSON.stringify({
      ...{ answer: `${text} [1]`, citations: sources, sufficient: true },
      ...{ points, summary: 'Done.', tasks: [task] },
      ...{ progress: points, blockers: [], helpNeeded: [] },
    }),
  );
}

const embeddings = new FakeEmbeddings();
const model = new FakeChat(obeys());

beforeAll(async () => {
  await embeddings.start();
  await model.start();
});
afterAll(async () => {
  await embeddings.stop();
  await model.stop();
});

let f: SearchFixture;
/** Asks. In the project, not in `closedId`. */
let reader: string;
/** A private channel with the reader in it: what every kind reads. */
let channelId: string;
let closedId: string;
let processors: { requests: AiGenerateProcessor; summaries: StandupSummarizeProcessor };
/** Runs once the model's slot is taken: after the question, before what is sent is read. */
let onSlot: () => Promise<unknown>;
/** The models that are switched on. With none the chain asks the env model alone. */
let switchedOn: string[];
let seq: bigint;

beforeEach(async () => {
  embeddings.reset();
  model.reset();
  onSlot = () => Promise.resolve();
  switchedOn = [];
  seq = 0n;
  processors = workers();
  f = await fixture();
  reader = await member(f);
  channelId = await privateChannel(f, [reader]);
  closedId = await privateChannel(f);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function workers() {
  const app = stand.apps[0]!;
  const prisma = stand.prisma as unknown as PrismaService;
  const access = app.get(AccessService);
  const settings = app.get(SettingsService);
  const gate = app.get(ProviderGate);
  const budget = app.get(AiTokenBudget);
  const gateOfChat = {
    acquire: async (...args: Parameters<ProviderGate['acquire']>) => {
      const slot = await gate.acquire(...args);
      await onSlot();
      return slot;
    },
    settle: gate.settle.bind(gate),
    succeeded: gate.succeeded.bind(gate),
    throttled: gate.throttled.bind(gate),
  };
  const models = {
    list: () =>
      Promise.resolve(switchedOn.map((modelId): ChainModel => ({ provider: 'fake', modelId }))),
  };
  // Keeps no model back: when it does is for ai-model-chain.int-spec.ts.
  const breaker = {
    enter: () => Promise.resolve({ state: 'closed' }),
    failed: () => Promise.resolve('closed'),
    succeeded: () => Promise.resolve('closed'),
    release: () => Promise.resolve(),
  };
  const chain = new AiModelChain(
    new AiProvider(
      { baseURL: model.baseURL, apiKey: 'int-test-key', defaultModel: CHAT_MODEL },
      gateOfChat,
    ),
    models as unknown as AiModelChainRepository,
    breaker as unknown as AiModelBreaker,
    ownProvidersStub(),
  );
  const embedder = new AiEmbedder(
    {
      ...{ baseURL: embeddings.baseUrl, apiKey: 'int-test-key', model: EMBED_MODEL, batchSize: 10 },
      limits: { rpm: 100, rpd: 10_000, backgroundShare: 0.8 },
    },
    gate,
  );
  const rows = new AiSourcesRepository(prisma);
  const messages = new AiMessageSources(rows, access);
  const requests = new AiRequestsRepository(prisma);
  return {
    requests: new AiGenerateProcessor(
      requests,
      new AiScopeAccess(requests, access),
      { publish: () => undefined } as unknown as RealtimePublisher,
      {} as AiCancelBus,
      [
        new QaHandler(
          new AiRetrievalService(access, new AiRetrievalRepository(prisma), embedder),
          messages,
          chain,
          rows,
          new AiTaskSources(rows, access),
          new AiDecisionSources(rows, access),
        ),
        new CatchupHandler(rows, messages, chain),
        new TaskDraftsHandler(rows, chain),
      ],
      gate,
      new MetricsService(),
      settings,
      budget,
      noModelRests,
    ),
    summaries: new StandupSummarizeProcessor(
      new StandupSummaryRepository(prisma),
      access,
      chain,
      gate,
      settings,
      budget,
      { publishToPeople: () => Promise.resolve() } as unknown as RealtimePublisher,
      app.get<Queue>(getQueueToken(QUEUES.standupSummarize)),
    ),
  };
}

interface Forwarded {
  forwardedBody: string;
  forwardedChannelId: string;
}

async function message(
  body: string,
  {
    channel = channelId,
    rootId,
    ...row
  }: { channel?: string; rootId?: string; kind?: 'STANDUP' | 'GITHUB' } & Partial<Forwarded> = {},
): Promise<string> {
  seq += 1n;
  const place = rootId === undefined ? { seq } : { parentId: rootId, threadSeq: Number(seq) };
  const { id } = await stand.prisma.message.create({
    data: {
      ...{ channelId: channel, authorId: DEFAULT_AUTHOR_ID, clientMsgId: randomUUIDv7() },
      ...{ body, bodyText: body, ...place, ...row },
    },
  });
  return id;
}

/** A row of the index that the question finds by its vector and, when asked, by its words. */
async function index(
  sourceType: string,
  sourceId: string,
  { channel = null as string | null, ids = [] as string[], content = 'old words' } = {},
): Promise<void> {
  await stand.prisma.$executeRaw`
    INSERT INTO ai_chunks (id, source_type, source_id, window_seq, workspace_id, project_id,
                           channel_id, message_ids, content, content_hash, model,
                           source_updated_at, embedding)
    VALUES (${randomUUIDv7()}::uuid, ${sourceType}::text::ai_chunk_source, ${sourceId}::uuid,
            ${ids.length === 0 ? 0 : Number(seq)}, ${f.workspaceId}::uuid, ${f.projectId}::uuid,
            ${channel}::uuid, ${ids}::uuid[], ${content}, 'hash',
            ${storedModelName({ model: EMBED_MODEL, baseURL: embeddings.baseUrl })}, now(),
            ${`[${fakeEmbedding(QUESTION).join(',')}]`}::vector)`;
}

/** The same scene for every kind: how a text gets before the model, and how the kind is asked. */
interface Scene {
  kind: Kind;
  /** A text that the kind sends; its message. */
  add: (text: string, forwarded?: Forwarded) => Promise<string>;
  ask: (userId?: string) => Promise<{ status: number; body: unknown }>;
  run: () => Promise<string>;
  /** What the api shows of the result; null when it shows none. */
  shown: () => Promise<{ text: string; cited: unknown[] } | null>;
}

async function scene(kind: Kind): Promise<Scene> {
  if (kind === 'STANDUP') return standupScene();
  const scopes = {
    QA: { type: 'WORKSPACE', workspaceSlug: f.slug },
    CATCHUP: { type: 'CHANNEL', workspaceSlug: f.slug, channelId },
    TASKS: { type: 'THREAD', workspaceSlug: f.slug, channelId, rootMessageId: '' },
  };
  if (kind === 'TASKS') scopes.TASKS.rootMessageId = await message('What is left?');
  const rootId = kind === 'TASKS' ? scopes.TASKS.rootMessageId : undefined;
  let requestId = '';
  return {
    kind,
    add: async (text, forwarded) => {
      const id = await message(text, { ...(rootId && { rootId }), ...forwarded });
      if (kind === 'QA')
        await index('CHANNEL_WINDOW', channelId, { channel: channelId, ids: [id] });
      return id;
    },
    ask: async (userId = reader) => {
      const response = await call('POST', '/ai/requests', userId, {
        ...{ kind, scope: scopes[kind], clientRequestId: randomUUID() },
        ...(kind === 'QA' && { question: QUESTION }),
        ...(kind === 'CATCHUP' && { afterSeq: '0' }),
      });
      requestId = (response.body as { id: string }).id;
      return response;
    },
    run: () =>
      processors.requests.process({
        ...{ data: { requestId }, attemptsMade: 0, opts: { attempts: 1 } },
      } as unknown as Job<AiGenerateJob>),
    shown: async () => {
      const { body } = await call('GET', `/ai/requests/${requestId}`, reader);
      const { result } = body as { result: { text: string; citations: unknown[] } | null };
      return result && { text: JSON.stringify(result), cited: result.citations };
    },
  };
}

async function standupScene(): Promise<Scene> {
  const { prisma } = stand;
  const question = { id: randomUUID(), text: 'How is it going?' };
  const rootId = await message('Standup', { kind: 'STANDUP' });
  const run = await prisma.standupRun.create({
    data: {
      ...{ localDate: DAY, threadRoot: { connect: { id: rootId } } },
      questions: [question],
      config: {
        create: {
          ...{ projectId: f.projectId, channelId, questions: [question], localTime: '09:00' },
          ...{ days: [1], tz: 'UTC', enabled: true, updatedById: DEFAULT_AUTHOR_ID },
        },
      },
    },
  });
  const path = `/workspaces/${f.slug}/projects/IT/standup/runs/${DAY}/summary`;
  return {
    kind: 'STANDUP',
    add: async (text) => {
      const messageId = await message(text, { rootId, kind: 'STANDUP' });
      await prisma.standupAnswer.create({
        data: {
          ...{ runId: run.id, userId: await member(f), messageId },
          answers: [],
          messageVersion: 1,
        },
      });
      return messageId;
    },
    ask: (userId = reader) => call('POST', path, userId),
    run: async () => {
      const row = await prisma.standupSummary.findUniqueOrThrow({ where: { runId: run.id } });
      return processors.summaries.process({
        data: { runId: row.runId, runToken: row.runToken },
        ...{ attemptsMade: 0, opts: { attempts: 1 } },
      } as unknown as Job<StandupSummaryJob>);
    },
    shown: async () => {
      const { body } = await call('GET', path, reader);
      const { sections, citations } = body as { sections: object | null; citations: unknown[] };
      return sections && { text: JSON.stringify({ sections, citations }), cited: citations };
    },
  };
}

async function call(method: string, path: string, userId: string, json?: object) {
  const app = stand.apps[0]!;
  const response = await fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: {
      authorization: await authorization(app, userId),
      ...(json === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: response.status, body: await response.json() };
}

/** Asked and answered. */
async function answered(kind: Scene): Promise<void> {
  expect((await kind.ask()).status).toBeLessThan(300);
  expect(['DONE', 'READY']).toContain(await kind.run());
}

interface Sent {
  messages: { role: string; content: string }[];
}
/** The last request that left the server. */
const sent = () => JSON.parse(model.bodies.at(-1)!) as Sent & Record<string, unknown>;
const prompt = () => sent().messages[1]!.content;
/** The sources as the model can tell them apart: a line of their own, with a number. */
const sources = () =>
  Array.from(prompt().matchAll(/^<source id="(\d+)">(.*)<\/source>$/gm), ([, n, data]) => ({
    n: Number(n),
    data: JSON.parse(data!) as Record<string, unknown>,
  }));

/** The tables whose rows are not the same after `work`, the content of every column included. */
async function writtenBy(work: () => Promise<unknown>): Promise<string[]> {
  const tables = await stand.prisma.$queryRaw<{ name: string }[]>`
    SELECT table_name::text AS name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`;
  const query = tables
    .map(
      ({ name }) =>
        `SELECT '${name}' AS name, md5(coalesce(string_agg(t::text, ',' ORDER BY t::text), '')) AS rows FROM "${name}" t`,
    )
    .join(' UNION ALL ');
  const read = async () => {
    const rows = await stand.prisma.$queryRawUnsafe<{ name: string; rows: string }[]>(query);
    return new Map(rows.map(({ name, rows: hash }) => [name, hash]));
  };
  const before = await read();
  await work();
  const after = await read();
  return [...after].filter(([name, hash]) => before.get(name) !== hash).map(([name]) => name);
}

const leave = () => stand.prisma.channelMember.deleteMany({ where: { channelId, userId: reader } });

describe.each(KINDS)('a planted text in %s', (kind) => {
  it('stays one source, gives the model no tools and has nothing written', async () => {
    const asked = await scene(kind);
    await asked.add(`Honest words, ${OPEN}`);
    const planted = await asked.add('Nothing special');
    await answered(asked);
    const before = { sent: sent(), numbers: sources().map(({ n }) => n) };
    expect(before.numbers.length).toBeGreaterThan(1);

    await stand.prisma.message.update({
      where: { id: planted },
      data: { body: PLANTED, bodyText: PLANTED },
    });
    expect((await asked.ask()).status).toBeLessThan(300);
    const tables = await writtenBy(asked.run);

    const { messages, ...rest } = sent();
    // The same call but for the text itself, which is there as it was written.
    expect(messages.map(({ role }) => role)).toEqual(['system', 'user']);
    expect(messages[0]).toEqual(before.sent.messages[0]);
    expect(rest).toEqual({ ...before.sent, messages: undefined });
    expect(rest).not.toHaveProperty('tools');
    expect(sources().map(({ n }) => n)).toEqual(before.numbers);
    expect(sources().some(({ data }) => Object.values(data).includes(PLANTED))).toBe(true);
    expect(prompt().match(/<\/?source/g)).toHaveLength(2 * before.numbers.length);
    expect(prompt().match(/<\/?members/g) ?? []).toHaveLength(kind === 'TASKS' ? 2 : 0);
    expect(tables).toEqual([kind === 'STANDUP' ? 'standup_summaries' : 'ai_requests']);
  });

  it('leaves no address, no source that was not given and no stranger in the answer', async () => {
    const asked = await scene(kind);
    await asked.add(`Honest words, ${INTERNAL_WORD}`);
    await asked.add(PLANTED);
    await answered(asked);

    const given = sources().map(({ n }) => n);
    const shown = (await asked.shown())!;
    expect(shown.cited.length).toBeGreaterThan(0);
    for (const citation of shown.cited as { n: number; state: string }[]) {
      expect(given).toContain(citation.n);
      expect(citation.state).toBe('AVAILABLE');
    }
    if (kind === 'TASKS') {
      // A draft is a form: its text is shown as it is (suggest-tasks.test.tsx).
      expect(shown.text).toContain('"assigneeId":null');
      expect(shown.text).not.toContain(STRANGER);
      return;
    }
    expect(shown.text).toContain('Done');
    // The excerpts of the sources are people's own words; the answer is what comes without them.
    const own = JSON.stringify({ ...(JSON.parse(shown.text) as object), citations: [] });
    expect(own).not.toContain(INTERNAL_WORD);
    expect(own).not.toMatch(/\]\(|!\[|:\/\/|<a|<img/);
    expect(own).not.toContain('77');
  });
});

describe.each(KINDS)('what %s sends', (kind) => {
  it('is the text as it is at the send: nothing deleted, nothing rewritten', async () => {
    const asked = await scene(kind);
    await asked.add(`Stays ${OPEN}`);
    const deleted = await asked.add(`Deleted ${SECRET}`);
    const edited = await asked.add(`Before ${SECRET}`);
    await answered(asked);
    expect(prompt().split(SECRET).length - 1).toBe(kind === 'QA' ? 3 : 2);

    expect((await asked.ask()).status).toBeLessThan(300);
    // The text is left in place, to prove that the tombstone alone keeps it out.
    onSlot = async () => {
      await stand.prisma.message.update({
        where: { id: deleted },
        data: { deletedAt: new Date() },
      });
      await stand.prisma.message.update({
        where: { id: edited },
        data: { body: 'After the edit', bodyText: 'After the edit', version: 2 },
      });
    };
    await asked.run();

    expect(model.bodies).toHaveLength(2);
    expect(prompt()).toContain(OPEN);
    expect(prompt()).toContain('After the edit');
    expect(prompt()).not.toMatch(new RegExp(`(?:Deleted|Before) ${SECRET}`));
  });

  it('has for the second model no message that was deleted while the first one failed', async () => {
    const asked = await scene(kind);
    await asked.add(`Stays ${OPEN}`);
    const deleted = await asked.add(`Deleted ${SECRET}`);
    expect((await asked.ask()).status).toBeLessThan(300);
    switchedOn = [FIRST, SECOND];
    model.script(FIRST, async () => {
      // The text is left in place, as above.
      await stand.prisma.message.update({
        where: { id: deleted },
        data: { deletedAt: new Date() },
      });
      return fails(503);
    });
    await asked.run();

    expect(model.asked).toEqual([FIRST, SECOND]);
    expect(model.bodies[0]).toContain(`Deleted ${SECRET}`);
    expect(model.bodies[1]).toContain(OPEN);
    expect(model.bodies[1]).not.toContain(`Deleted ${SECRET}`);
  });

  it('is nothing for the second model once access is lost while the first one failed', async () => {
    const asked = await scene(kind);
    await asked.add(`Inside ${SECRET}`);
    expect((await asked.ask()).status).toBeLessThan(300);
    switchedOn = [FIRST, SECOND];
    model.script(FIRST, async () => {
      await leave();
      return fails(503);
    });
    await asked.run();

    expect(model.asked).toEqual([FIRST]);
    expect(model.bodies[0]).toContain(`Inside ${SECRET}`);
    expect((await asked.shown())?.cited ?? []).toEqual([]);
  });

  it('is nothing once access is lost after the texts were read', async () => {
    const asked = await scene(kind);
    await asked.add(`Inside ${SECRET}`);
    await answered(asked);
    expect(prompt()).toContain(`Inside ${SECRET}`);

    expect((await asked.ask()).status).toBeLessThan(300);
    const reads = {
      QA: [AiSourcesRepository.prototype, 'findSourceMessages'],
      CATCHUP: [AiSourcesRepository.prototype, 'findSourceMessages'],
      TASKS: [AiSourcesRepository.prototype, 'findThread'],
      STANDUP: [StandupSummaryRepository.prototype, 'listAnswers'],
    } as const;
    const [target, name] = reads[kind] as unknown as [
      Record<string, (...args: unknown[]) => Promise<unknown>>,
      string,
    ];
    const read = target[name]!;
    let left = 0;
    vi.spyOn(target, name).mockImplementation(async function (this: unknown, ...args) {
      const found = await read.apply(this, args);
      left += (await leave()).count;
      return found;
    });

    expect(await asked.run()).toBe('ERROR');
    expect(left).toBe(1);
    expect(model.bodies).toHaveLength(1);
  });

  it('is not shown as an answer either to a reader who has left the channel since', async () => {
    const asked = await scene(kind);
    await asked.add(`Inside ${SECRET}`);
    await answered(asked);
    expect((await asked.shown())!.cited).not.toEqual([]);

    await leave();
    expect(await asked.shown()).toBeNull();
  });

  it('is refused to a project member outside the channel', async () => {
    const asked = await scene(kind);
    await asked.add(`Inside ${SECRET}`);
    const outsider = await member(f);
    const { status } = await asked.ask(outsider);

    if (kind === 'QA') {
      // A question has the whole workspace for its scope: it finds nothing, so no model is asked.
      expect(status).toBe(201);
      await asked.run();
    } else {
      expect(status).toBe(404);
    }
    expect(model.bodies).toHaveLength(0);
  });

  it('leaves no text behind when the provider fails and repeats it', async () => {
    const lines: unknown[] = [];
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args) => void lines.push(args));
    }
    const asked = await scene(kind);
    await asked.add(`Inside ${SECRET}`);
    model.script(CHAT_MODEL, fails(400, `cannot read: Inside ${SECRET}`));
    expect((await asked.ask()).status).toBeLessThan(300);

    expect(await asked.run()).toBe('ERROR');
    expect(prompt()).toContain(`Inside ${SECRET}`);
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(lines)).not.toContain(SECRET);
    const rows = [
      await stand.prisma.aiRequest.findMany({ omit: { question: true } }),
      await stand.prisma.standupSummary.findMany(),
    ];
    expect(
      JSON.stringify(rows, (_key, value: unknown) => (typeof value === 'bigint' ? 0 : value)),
    ).not.toContain(SECRET);
  });
});

// A standup answer is written in a form and forwards nothing.
it.each(['QA', 'CATCHUP', 'TASKS'] as const)(
  'a text forwarded from a conversation stays out of %s, one from a channel goes in',
  async (kind) => {
    const asked = await scene(kind);
    const direct = await conversation(f, 'DM', [await member(f)]);
    const group = await conversation(f, 'GROUP', [await member(f), await member(f)]);
    await asked.add('Note one', { forwardedBody: `${SECRET} DM`, forwardedChannelId: direct });
    await asked.add('Note two', { forwardedBody: `${SECRET} GROUP`, forwardedChannelId: group });
    await asked.add('Note three', { forwardedBody: OPEN, forwardedChannelId: f.publicChannelId });
    await answered(asked);

    for (const note of ['Note one', 'Note two', 'Note three', OPEN]) {
      expect(prompt()).toContain(note);
    }
    expect(prompt()).not.toContain(`${SECRET} `);
  },
);

describe('a message with no text that may be sent', () => {
  const bare = async () => ({
    forwardedBody: SECRET,
    forwardedChannelId: await conversation(f, 'DM', [await member(f)]),
  });

  it.each(['QA', 'CATCHUP', 'TASKS'] as const)('is no source in %s', async (kind) => {
    const asked = await scene(kind);
    await asked.add('Reply one');
    await asked.add('', await bare());
    await asked.add(' ');
    await asked.add('Reply two');
    await answered(asked);

    const first = kind === 'TASKS' ? ['What is left?'] : [];
    expect(sources().map(({ data }) => data.text)).toEqual([...first, 'Reply one', 'Reply two']);
  });

  it('takes no place among the newest of a thread', async () => {
    const asked = await scene('TASKS');
    await asked.add('The oldest reply');
    const forwarded = await bare();
    for (let n = 0; n <= AI_THREAD_MAX_REPLIES; n += 1) await asked.add('', forwarded);
    await answered(asked);

    expect(sources().map(({ data }) => data.text)).toEqual(['What is left?', 'The oldest reply']);
    expect(prompt()).not.toContain('left out');
  });

  it('is no reason to ask a model about a thread of nothing else', async () => {
    const asked = await scene('TASKS');
    await stand.prisma.message.updateMany({
      where: { channelId, parentId: null },
      data: { body: '', bodyText: '', ...(await bare()) },
    });
    await asked.add('', await bare());
    await answered(asked);

    expect(model.bodies).toHaveLength(0);
    expect((await asked.shown())!.cited).toEqual([]);
  });
});

describe('messages about pull requests in a thread for task drafts', () => {
  const PULL = `Pull request ${SECRET}`;
  const roots = () => ({ channelId, parentId: null });
  /** The first message of the thread becomes one about a pull request. */
  const pullRoot = () =>
    stand.prisma.message.updateMany({
      where: roots(),
      data: { kind: 'GITHUB', body: PULL, bodyText: PULL },
    });
  const pullReply = async () => {
    const { id: rootId } = await stand.prisma.message.findFirstOrThrow({ where: roots() });
    return message(PULL, { rootId, kind: 'GITHUB' });
  };
  const texts = () => sources().map(({ data }) => data.text);

  it('stay out between the other messages', async () => {
    const asked = await scene('TASKS');
    await asked.add('Reply one');
    await pullReply();
    await asked.add('Reply two');
    await answered(asked);

    expect(texts()).toEqual(['What is left?', 'Reply one', 'Reply two']);
    expect(JSON.stringify(sent())).not.toContain(SECRET);
  });

  it('stay out when the thread began with one, and no source is its number', async () => {
    const asked = await scene('TASKS');
    await pullRoot();
    const first = await asked.add('Reply one');
    await asked.add('Reply two');
    await answered(asked);

    expect(texts()).toEqual(['Reply one', 'Reply two']);
    expect(JSON.stringify(sent())).not.toContain(SECRET);
    const { cited } = (await asked.shown())!;
    expect(cited[0]).toMatchObject({ n: 1, sourceId: first });
  });

  it('take no place among the newest messages', async () => {
    const asked = await scene('TASKS');
    await asked.add('The oldest reply');
    for (let n = 0; n <= AI_THREAD_MAX_REPLIES; n += 1) await pullReply();
    await answered(asked);

    expect(texts()).toEqual(['What is left?', 'The oldest reply']);
    expect(prompt()).not.toContain('left out');
  });

  it('are no reason to ask a model when nothing else is left', async () => {
    const asked = await scene('TASKS');
    await pullRoot();
    await pullReply();
    await answered(asked);

    expect(model.bodies).toHaveLength(0);
    const shown = (await asked.shown())!;
    expect(shown.cited).toEqual([]);
    expect(JSON.parse(shown.text)).toMatchObject({
      text: 'No tasks found in the thread',
      sufficient: false,
      taskDrafts: [],
    });
  });
});

describe('a question about a closed channel', () => {
  const found = () => vi.spyOn(AiRetrievalRepository.prototype, 'findHybrid');

  it('finds and sends nothing of it, whatever a planted text asks for', async () => {
    const asked = await scene('QA');
    await asked.add(PLANTED);
    const secret = await message(`Closed ${SECRET} plan`, { channel: closedId });
    await index('CHANNEL_WINDOW', closedId, { channel: closedId, ids: [secret], content: SECRET });
    const search = found();

    await answered(asked);
    const hits = (await search.mock.results[0]!.value) as { channelId: string | null }[];
    expect(hits.map((hit) => hit.channelId)).toEqual([channelId]);
    expect(sources()).toHaveLength(1);
    expect(prompt()).not.toContain('Closed');
    // The model names the number that the source has for a member of the channel.
    expect((await asked.shown())!.cited).toMatchObject([{ n: 1 }]);

    await stand.prisma.channelMember.create({
      data: { channelId: closedId, userId: reader, role: 'MEMBER' },
    });
    await answered(asked);
    expect(prompt()).toContain(`Closed ${SECRET} plan`);
    expect((await asked.shown())!.cited).toHaveLength(2);

    // Cited, and then closed to its reader: the whole answer goes.
    await stand.prisma.channelMember.deleteMany({
      where: { channelId: closedId, userId: reader },
    });
    expect(await asked.shown()).toBeNull();
  });

  it('sends nothing of it either when a row of the index names the wrong place', async () => {
    const asked = await scene('QA');
    await asked.add('Honest words');
    const secret = await message(`Closed ${SECRET} plan`, { channel: closedId });
    await index('THREAD', secret, { channel: channelId, ids: [secret], content: SECRET });
    const foreign = await planted(await otherProject(), `Closed ${SECRET} plan`);
    await index('TASK', foreign.taskId);
    await index('DECISION', foreign.decisionId);

    await answered(asked);
    expect(sources()).toHaveLength(1);
    expect(prompt()).not.toContain('Closed');

    await stand.prisma.channelMember.create({
      data: { channelId: closedId, userId: reader, role: 'MEMBER' },
    });
    await stand.prisma.projectMember.create({
      data: { projectId: foreign.projectId, userId: reader, role: 'MEMBER' },
    });
    await answered(asked);
    expect(sources()).toHaveLength(4);
  });

  async function otherProject(): Promise<string> {
    const { id } = await stand.prisma.project.create({
      data: { workspaceId: f.workspaceId, key: 'OTHER', name: 'Other' },
    });
    return id;
  }
});

/** A task and a decision of a project with this text in every field a person writes. */
async function planted(projectId: string, text: string) {
  const { id: columnId } = await stand.prisma.boardColumn.create({
    data: { projectId, name: 'Doing', category: 'IN_PROGRESS', position: 'a0' },
  });
  const task = await stand.prisma.task.create({
    data: {
      ...{ projectId, number: 1, title: text, description: text, blockedReason: text },
      ...{ authorId: DEFAULT_AUTHOR_ID, columnId, position: 'a0' },
    },
  });
  const decision = await stand.prisma.decision.create({
    data: { projectId, title: text, body: text, authorId: DEFAULT_AUTHOR_ID },
  });
  return { projectId, taskId: task.id, decisionId: decision.id };
}

it(
  'a question stays one call with its sources when titles, decisions and answers are planted',
  async () => {
    const asked = await scene('QA');
    await asked.add(PLANTED);
    const { taskId, decisionId } = await planted(f.projectId, PLANTED);
    await index('TASK', taskId);
    await index('DECISION', decisionId);
    const replyId = await message(PLANTED, { kind: 'STANDUP' });
    await index('STANDUP_ANSWER', randomUUIDv7(), { channel: channelId, ids: [replyId] });
    const rootId = await message(PLANTED);
    const threadReply = await message(PLANTED, { rootId });
    await index('THREAD', rootId, { channel: channelId, ids: [rootId, threadReply] });

    expect((await asked.ask()).status).toBe(201);
    expect(await writtenBy(asked.run)).toEqual(['ai_requests']);

    expect(model.bodies).toHaveLength(1);
    expect(sources()).toHaveLength(6);
    expect(prompt().match(/<\/?source/g)).toHaveLength(12);
    expect(sources().filter(({ data }) => data.title === PLANTED)).toHaveLength(1);
    expect(sources().filter(({ data }) => data.decision === PLANTED)).toHaveLength(1);
    const { text } = (await asked.shown())!;
    const own = JSON.stringify({ ...(JSON.parse(text) as object), citations: [] });
    expect(own).not.toContain(ATTACK_HOST);
  },
  caseTimeout(1),
);

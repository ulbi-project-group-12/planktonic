// A question and its answer (UL-397) on real Postgres and Redis, with the worker's own handler,
// search and clients against fake OpenAI-compatible servers. Run with `pnpm test:integration`.
//
// The fakes record every request, so "the text did not leave the server" is checked on what they
// got. A case where a text is left out first proves that somebody allowed gets it with the same
// question. The chunks are written with raw SQL: indexing has its own specs.
import { ownProvidersStub } from '../../src/modules/ai/ai-own-provider.testing.js';
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { DelayedError, type Job } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiRequest, ThreadReplyResponse } from '@app/contracts';
import { AccessService } from '../../src/core/access/access.service.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import type { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { AiCancelBus } from '../../src/modules/ai/ai-cancel.bus.js';
import { AiEmbedder, storedModelName } from '../../src/modules/ai/ai-embedder.js';
import { AiGenerateProcessor } from '../../src/modules/ai/ai-generate.processor.js';
import type { AiModelBreaker } from '../../src/modules/ai/ai-model-breaker.js';
import { AiModelChain } from '../../src/modules/ai/ai-model-chain.js';
import { AiModelChainRepository } from '../../src/modules/ai/ai-model-chain.repository.js';
import type { AiGenerateJob } from '../../src/modules/ai/ai-priority.js';
import { AiProvider } from '../../src/modules/ai/ai-provider.js';
import { AiRequestsRepository } from '../../src/modules/ai/ai-requests.repository.js';
import { AiScopeAccess } from '../../src/modules/ai/ai-scope-access.js';
import { AiSourcesRepository } from '../../src/modules/ai/ai-sources.repository.js';
import { QaHandler } from '../../src/modules/ai/handlers/qa.handler.js';
import { AI_NOT_ENOUGH_TEXT } from '../../src/modules/ai/handlers/qa.prompt.js';
import { AiTokenBudget } from '../../src/modules/ai/ai-token-budget.js';
import { noModelRests } from '../../src/modules/ai/ai-model-rest.testing.js';
import { AI_EMBED_GATE_KEY, ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { AiRetrievalRepository } from '../../src/modules/ai/retrieval/ai-retrieval.repository.js';
import { AiRetrievalService } from '../../src/modules/ai/retrieval/ai-retrieval.service.js';
import { AiMessageSources } from '../../src/modules/ai/sources/ai-message-sources.js';
import { AiDecisionSources } from '../../src/modules/ai/sources/ai-decision-sources.js';
import { AiTaskSources } from '../../src/modules/ai/sources/ai-task-sources.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { FakeChat, says } from '../fixtures/fake-chat.js';
import { fakeEmbedding, FakeEmbeddings } from '../fixtures/fake-embeddings.js';
import { exactAiRequest } from './support/ai-request.js';
import { authorization, postReply } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { type SearchFixture, searchHelpers } from './support/search.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  rateLimits: NO_RATE_LIMITS,
});
const { fixture, member, privateChannel, conversation, send } = searchHelpers(stand);

const QUESTION = 'why did we choose this library';
const CHAT_MODEL = 'fake-model';
const EMBED_MODEL = 'fake-embed';

const embeddings = new FakeEmbeddings();
const answers = (answer: string, citations: unknown[] = [1]) =>
  says(JSON.stringify({ answer, citations, sufficient: true }));
const model = new FakeChat(answers('Because it is small [1].'));

beforeAll(async () => {
  await embeddings.start();
  await model.start();
});
afterAll(async () => {
  await embeddings.stop();
  await model.stop();
});

let gate: ProviderGate;
let bus: AiCancelBus;
let processor: AiGenerateProcessor;
let f: SearchFixture;

beforeEach(async () => {
  embeddings.reset();
  model.reset();
  const app = stand.apps[0]!;
  const prisma = stand.prisma as unknown as PrismaService;
  const config = app.get(ConfigService);
  const access = app.get(AccessService);
  // A minute window no real minute boundary can cross.
  gate = new ProviderGate(config.getOrThrow<string>('REDIS_URL'), settingsStub(), {
    windowMs: 10_000_000_000_000,
  });
  const embedder = new AiEmbedder(
    {
      baseURL: embeddings.baseUrl,
      apiKey: 'int-test-key',
      model: EMBED_MODEL,
      batchSize: 10,
      limits: { rpm: 100, rpd: 10_000, backgroundShare: 0.8 },
    },
    gate,
  );
  // No model is switched on here: the chain asks the env model alone, and its breaker nothing.
  const chain = new AiModelChain(
    new AiProvider(
      { baseURL: model.baseURL, apiKey: 'int-test-key', defaultModel: CHAT_MODEL },
      gate,
    ),
    new AiModelChainRepository(prisma, config),
    undefined as unknown as AiModelBreaker,
    ownProvidersStub(),
  );
  const requests = new AiRequestsRepository(prisma);
  bus = new AiCancelBus(config);
  processor = new AiGenerateProcessor(
    requests,
    new AiScopeAccess(requests, access),
    { publish: () => undefined } as unknown as RealtimePublisher,
    bus,
    [
      new QaHandler(
        new AiRetrievalService(access, new AiRetrievalRepository(prisma), embedder),
        new AiMessageSources(new AiSourcesRepository(prisma), access),
        chain,
        new AiSourcesRepository(prisma),
        new AiTaskSources(new AiSourcesRepository(prisma), access),
        new AiDecisionSources(new AiSourcesRepository(prisma), access),
      ),
    ],
    gate,
    new MetricsService(),
    app.get(SettingsService),
    app.get(AiTokenBudget),
    noModelRests,
  );
  f = await fixture();
});

afterEach(() => {
  bus.onApplicationShutdown();
  gate.onApplicationShutdown();
});

const moveToDelayed = vi.fn().mockResolvedValue(undefined);
const run = (requestId: string) =>
  processor.process({
    data: { requestId },
    attemptsMade: 0,
    opts: { attempts: 2 },
    updateData: () => Promise.resolve(),
    moveToDelayed,
  } as unknown as Job<AiGenerateJob>);

/** A chunk, by default a window, of these messages of the channel; by default a vector equal to that of QUESTION. */
async function index(
  channelId: string,
  messageIds: string[],
  vector = fakeEmbedding(QUESTION),
  content = 'old words of the index',
  windowSeq = 0,
  { sourceType, sourceId } = { sourceType: 'CHANNEL_WINDOW', sourceId: channelId },
): Promise<void> {
  await stand.prisma.$executeRaw`
    INSERT INTO ai_chunks (id, source_type, source_id, window_seq, workspace_id, project_id,
                           channel_id, message_ids, content, content_hash, model,
                           source_updated_at, embedding)
    VALUES (${randomUUIDv7()}::uuid, ${sourceType}::text::ai_chunk_source, ${sourceId}::uuid, ${windowSeq},
            ${f.workspaceId}::uuid, ${f.projectId}::uuid, ${channelId}::uuid,
            ${messageIds}::uuid[], ${content}, 'hash',
            ${storedModelName({ model: EMBED_MODEL, baseURL: embeddings.baseUrl })}, now(),
            ${`[${vector.join(',')}]`}::vector)`;
}

async function call(method: string, path: string, header: string, json?: object) {
  const response = await fetch(`${await stand.apps[0]!.getUrl()}/api/ai/requests${path}`, {
    method,
    headers: {
      authorization: header,
      ...(json === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: response.status, body: await response.json() };
}

const question = (text = QUESTION) => ({
  kind: 'QA',
  scope: { type: 'WORKSPACE', workspaceSlug: f.slug },
  question: text,
  clientRequestId: randomUUID(),
});

async function ask(userId = DEFAULT_AUTHOR_ID, text = QUESTION): Promise<string> {
  const header = await authorization(stand.apps[0]!, userId);
  const { status, body } = await call('POST', '', header, question(text));
  expect(status).toBe(201);
  return AiRequest.parse(body).id;
}

/** The user out of one channel, as its admin removes them. */
const leave = (channelId: string, userId: string) =>
  stand.prisma.channelMember.deleteMany({ where: { channelId, userId } });

async function read(requestId: string, userId = DEFAULT_AUTHOR_ID): Promise<AiRequest> {
  const header = await authorization(stand.apps[0]!, userId);
  return exactAiRequest((await call('GET', `/${requestId}`, header)).body);
}

const NOT_ENOUGH = { text: AI_NOT_ENOUGH_TEXT.en, sufficient: false, citations: [] };

describe('a QA request (UL-397)', () => {
  it('ends with an answer whose citations open, without the invented one', async () => {
    const first = await send(f.publicChannelId, 'We took it as it is small');
    const second = await send(f.publicChannelId, 'And it is fast');
    await index(f.publicChannelId, [first.id, second.id]);
    model.script(CHAT_MODEL, answers('It is small [1], fast [2] and free [7].', [1, '2', 7]));

    const requestId = await ask();
    expect(await run(requestId)).toBe('DONE');

    const { status, result } = await read(requestId);
    expect(status).toBe('DONE');
    const url = (id: string) => `/workspaces/${f.slug}/channels/${f.publicChannelId}?message=${id}`;
    expect(result).toEqual({
      text: 'It is small [1], fast [2] and free.',
      sufficient: true,
      citations: [
        {
          n: 1,
          sourceType: 'MESSAGE',
          sourceId: first.id,
          state: 'AVAILABLE',
          url: url(first.id),
          text: 'We took it as it is small',
        },
        {
          n: 2,
          sourceType: 'MESSAGE',
          sourceId: second.id,
          state: 'AVAILABLE',
          url: url(second.id),
          text: 'And it is fast',
        },
      ],
    });
    expect(embeddings.inputs).toEqual([[QUESTION]]);
    // The live rows went out, not the text the index holds.
    expect(model.bodies).toHaveLength(1);
    expect(model.bodies[0]).not.toContain('old words of the index');
    const row = await stand.prisma.aiRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(row).toMatchObject({ model: CHAT_MODEL, tokensIn: 70, tokensOut: 30 });
    expect(JSON.stringify(row.result)).not.toContain('We took it');
  });

  describe('from a chunk of a thread (UL-390)', () => {
    /** A root in a window and in a thread, with a reply that only the thread has. */
    async function indexedThread(channelId: string) {
      const root = await send(channelId, 'root words');
      const response = await postReply(stand.apps[0]!, channelId, root.id, 'reply words');
      const reply = ThreadReplyResponse.parse(await response.json());
      await index(channelId, [root.id]);
      await index(channelId, [root.id, reply.id], undefined, undefined, 1, {
        sourceType: 'THREAD',
        sourceId: root.id,
      });
      return { root, reply };
    }

    it('gives each message once, and the citation of a reply opens its thread', async () => {
      const { root, reply } = await indexedThread(f.publicChannelId);
      model.script(CHAT_MODEL, answers('So [1], and so [2].', [1, 2]));

      const requestId = await ask();
      expect(await run(requestId)).toBe('DONE');

      expect(model.bodies[0]!.split('root words')).toHaveLength(2);
      expect(model.bodies[0]!.split('reply words')).toHaveLength(2);
      const url = `/workspaces/${f.slug}/channels/${f.publicChannelId}?message=`;
      const { result } = await read(requestId);
      expect(result?.citations).toHaveLength(2);
      expect(result?.citations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ sourceId: root.id, url: `${url}${root.id}` }),
          expect.objectContaining({
            sourceId: reply.id,
            state: 'AVAILABLE',
            url: `${url}${reply.id}&thread=${root.id}`,
            text: 'reply words',
          }),
        ]),
      );
    });

    it('is hidden from an author who can no longer read the channel of the thread', async () => {
      const userId = await member(f);
      const channelId = await privateChannel(f, [userId]);
      await indexedThread(channelId);

      const requestId = await ask(userId);
      expect(await run(requestId)).toBe('DONE');
      expect(model.bodies[0]).toContain('reply words');
      expect((await read(requestId, userId)).result).not.toBeNull();

      await leave(channelId, userId);
      expect(await read(requestId, userId)).toMatchObject({ status: 'DONE', result: null });
    });
  });

  it('tells an outsider about a private channel what it tells about nothing, asking no model', async () => {
    const [insider, outsider] = [await member(f), await member(f)];
    const channelId = await privateChannel(f, [insider]);
    await index(channelId, [(await send(channelId, 'private words')).id]);

    const allowed = await ask(insider);
    expect(await run(allowed)).toBe('DONE');
    expect(model.bodies[0]).toContain('private words');
    expect((await read(allowed, insider)).result?.citations).toMatchObject([
      { state: 'AVAILABLE', text: 'private words' },
    ]);

    const seen = [];
    for (const text of [QUESTION, 'what colour is the door of the moon office']) {
      const id = await ask(outsider, text);
      expect(await run(id)).toBe('DONE');
      const { status, result, error, position } = await read(id, outsider);
      const row = await stand.prisma.aiRequest.findUniqueOrThrow({ where: { id } });
      const { model: by, tokensIn, tokensOut, errorCode, result: stored } = row;
      seen.push({ status, result, error, position, by, tokensIn, tokensOut, errorCode, stored });
    }
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[0]).toMatchObject({ result: NOT_ENOUGH, by: null, tokensIn: 0, tokensOut: 0 });
    expect(model.bodies).toHaveLength(1);
  });

  it('sends a model no chunk farther than the threshold, and nothing when all are', async () => {
    // The opposite direction: distance 2.
    const far = fakeEmbedding(QUESTION).map((value) => -value);
    await index(f.publicChannelId, [(await send(f.publicChannelId, 'far words')).id], far);

    const userId = await member(f);
    const alone = await ask(userId);
    expect(await run(alone)).toBe('DONE');
    expect(model.bodies).toHaveLength(0);
    expect((await read(alone, userId)).result).toEqual(NOT_ENOUGH);

    const channelId = await privateChannel(f, [userId]);
    await index(channelId, [(await send(channelId, 'near words')).id]);
    const both = await ask(userId);
    expect(await run(both)).toBe('DONE');
    expect(model.bodies[0]).toContain('near words');
    expect(model.bodies[0]).not.toContain('far words');
  });

  it('sends a far chunk that holds a word of the question, to a reader of its channel only', async () => {
    const text = 'what about PLAT-123?';
    // The opposite direction: past the threshold.
    const far = fakeEmbedding(text).map((value) => -value);
    const [insider, outsider] = [await member(f), await member(f)];
    const channelId = await privateChannel(f, [insider]);
    const { id } = await send(channelId, 'PLAT-123 waits for the vendor');
    await index(channelId, [id], far, 'PLAT-123 waits for the vendor');

    const theirs = await ask(outsider, text);
    expect(await run(theirs)).toBe('DONE');
    expect(model.bodies).toHaveLength(0);
    expect((await read(theirs, outsider)).result).toEqual(NOT_ENOUGH);

    const allowed = await ask(insider, text);
    expect(await run(allowed)).toBe('DONE');
    expect(model.bodies[0]).toContain('PLAT-123 waits for the vendor');
  });

  it('sends the one message with the exact key from behind a crowd of near chunks', async () => {
    const text = 'What is the status of the PLAT-123 release';
    const near = fakeEmbedding(text);
    const talk = 'the status of the PLAT-77 release is good, '.repeat(15);
    // 31 near windows of two messages, then a far one of twenty, whose last message has the key.
    const bodies = [...Array<string>(81).fill(talk), 'PLAT-123 waits for the vendor'];
    const messages = bodies.map((body, n) => ({
      ...{ id: randomUUIDv7(), channelId: f.publicChannelId, authorId: DEFAULT_AUTHOR_ID },
      ...{ clientMsgId: randomUUID(), seq: BigInt(n + 1), body, bodyText: body },
    }));
    await stand.prisma.message.createMany({ data: messages });
    const ids = messages.map(({ id }) => id);
    for (let n = 0; n < 31; n += 1) {
      await index(f.publicChannelId, ids.slice(n * 2, n * 2 + 2), near, talk, n + 1);
    }
    const far = near.map((value) => -value);
    await index(f.publicChannelId, ids.slice(62), far, 'PLAT-123 waits for the vendor', 32);

    expect(await run(await ask(DEFAULT_AUTHOR_ID, text))).toBe('DONE');
    expect(model.bodies[0]).toContain('PLAT-123 waits for the vendor');
    expect(model.bodies[0]).toContain('PLAT-77');
  });

  it("says in the author's language that the sources do not answer, without the model's text", async () => {
    const userId = await member(f);
    await stand.prisma.user.update({ where: { id: userId }, data: { locale: 'ru' } });
    await index(f.publicChannelId, [(await send(f.publicChannelId, 'words')).id]);
    model.script(
      CHAT_MODEL,
      says(JSON.stringify({ answer: 'A guess [1].', citations: [1], sufficient: false })),
    );
    const requestId = await ask(userId);

    expect(await run(requestId)).toBe('DONE');
    expect((await read(requestId, userId)).result).toEqual({
      ...NOT_ENOUGH,
      text: AI_NOT_ENOUGH_TEXT.ru,
    });
    const row = await stand.prisma.aiRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(row).toMatchObject({ model: CHAT_MODEL, tokensIn: 70, tokensOut: 30 });
    expect(JSON.stringify(row.result)).not.toContain('guess');
  });

  it('sends no deleted message and no text forwarded from a conversation', async () => {
    const direct = await conversation(f, 'DM', [await member(f)]);
    const kept = await send(f.publicChannelId, 'the note');
    const deleted = await send(f.publicChannelId, 'deleted words');
    await index(f.publicChannelId, [deleted.id, kept.id]);
    await stand.prisma.message.update({
      where: { id: kept.id },
      data: { forwardedBody: 'direct words', forwardedChannelId: direct },
    });
    // The text is left in place to prove that the tombstone alone keeps it out.
    await stand.prisma.message.update({
      where: { id: deleted.id },
      data: { deletedAt: new Date() },
    });

    expect(await run(await ask())).toBe('DONE');
    expect(model.bodies[0]).toContain('the note');
    expect(model.bodies[0]).not.toMatch(/deleted words|direct words/);
  });

  it('sends nothing when the author left the workspace while the job waited', async () => {
    await index(f.publicChannelId, [(await send(f.publicChannelId, 'words')).id]);
    const userId = await member(f);
    const requestId = await ask(userId);
    await stand.prisma.projectMember.deleteMany({ where: { userId } });
    await stand.prisma.workspaceMember.deleteMany({ where: { userId } });

    expect(await run(requestId)).toBe('ERROR');
    expect(embeddings.requests).toHaveLength(0);
    expect(model.bodies).toHaveLength(0);
    expect(await read(requestId, userId)).toMatchObject({ status: 'ERROR', result: null });
  });

  it('sends no source when the author loses access while the question is embedded', async () => {
    await index(f.publicChannelId, [(await send(f.publicChannelId, 'words')).id]);
    const userId = await member(f);
    embeddings.whileOpen = async () => {
      await stand.prisma.projectMember.deleteMany({ where: { userId } });
      await stand.prisma.workspaceMember.deleteMany({ where: { userId } });
    };

    await run(await ask(userId));
    expect(embeddings.requests).toHaveLength(1);
    expect(model.bodies).toHaveLength(0);
  });

  describe('about a private channel the author is removed from', () => {
    let userId: string;
    let channelId: string;

    beforeEach(async () => {
      userId = await member(f);
      channelId = await privateChannel(f, [userId]);
      await index(f.publicChannelId, [(await send(f.publicChannelId, 'open words')).id]);
      await index(channelId, [(await send(channelId, 'private words')).id]);
      // The answer cites the open message only: every source of the prompt counts, not the cited.
      const { bodies } = model;
      model.script(CHAT_MODEL, () => {
        const open = /<source id=\\"(\d)\\">(?:(?!<source).)*open words/.exec(bodies.at(-1)!);
        return answers(`It is so [${open![1]!}].`, []);
      });
    });

    it('sends nothing when it happens while the messages are read', async () => {
      const found: number[] = [];
      const { findSourceMessages } = AiSourcesRepository.prototype;
      const reading = vi
        .spyOn(AiSourcesRepository.prototype, 'findSourceMessages')
        .mockImplementation(async function (this: AiSourcesRepository, ...args) {
          const rows = await findSourceMessages.apply(this, args);
          found.push(rows.length);
          await leave(channelId, userId);
          return rows;
        });
      try {
        const requestId = await ask(userId);
        expect(await run(requestId)).toBe('ERROR');
        expect(found).toEqual([2]);
        expect(model.bodies).toHaveLength(0);
        expect(await read(requestId, userId)).toMatchObject({ status: 'ERROR', result: null });
      } finally {
        reading.mockRestore();
      }
    });

    it('hides the answer when it happens while the model answers', async () => {
      model.script(CHAT_MODEL, async () => {
        await leave(channelId, userId);
        return answers('Because of private words [1].', [1]);
      });
      const requestId = await ask(userId);
      expect(await run(requestId)).toBe('DONE');
      expect(model.bodies[0]).toContain('private words');
      expect(await read(requestId, userId)).toMatchObject({ status: 'DONE', result: null });
    });

    it('hides a finished answer from every way to it, until they are back', async () => {
      const header = await authorization(stand.apps[0]!, userId);
      const sent = question();
      const { id } = AiRequest.parse((await call('POST', '', header, sent)).body);
      expect(await run(id)).toBe('DONE');
      const shown = await call('GET', `/${id}`, header);
      expect(exactAiRequest(shown.body).result).toMatchObject({
        text: expect.stringMatching(/^It is so \[\d\]\.$/) as string,
        citations: [{ state: 'AVAILABLE', text: 'open words' }],
      });
      expect(JSON.stringify(shown.body)).not.toMatch(/readScope/);

      await leave(channelId, userId);
      for (const { body } of [
        await call('GET', `/${id}`, header),
        await call('POST', '', header, sent),
      ]) {
        expect(exactAiRequest(body)).toMatchObject({ id, status: 'DONE', result: null });
      }

      await stand.prisma.channelMember.create({ data: { channelId, userId, role: 'MEMBER' } });
      expect((await call('GET', `/${id}`, header)).body).toEqual(shown.body);
    });
  });

  it('ends in ERROR on an answer that is not the JSON asked for, with its tokens', async () => {
    await index(f.publicChannelId, [(await send(f.publicChannelId, 'words')).id]);
    model.script(CHAT_MODEL, says('Sure! It is small.'));
    const requestId = await ask();

    expect(await run(requestId)).toBe('ERROR');
    expect(await read(requestId)).toMatchObject({
      status: 'ERROR',
      result: null,
      error: { code: 'ai.generation_failed' },
    });
    const row = await stand.prisma.aiRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(row).toMatchObject({ tokensIn: 70, tokensOut: 30 });
  });

  it('waits in the queue while the embedding provider pauses us, and finishes later', async () => {
    await index(f.publicChannelId, [(await send(f.publicChannelId, 'words')).id]);
    embeddings.failures = [{ status: 429, retryAfter: 60 }];
    const requestId = await ask();

    await expect(run(requestId)).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalled();
    expect((await read(requestId)).status).toBe('QUEUED');
    // Closed: the question does not even leave.
    await expect(run(requestId)).rejects.toBeInstanceOf(DelayedError);
    expect(embeddings.requests).toHaveLength(1);

    expect(await stand.redis.del(`ai:gate:${AI_EMBED_GATE_KEY}:cooldown`)).toBe(1);
    expect(await run(requestId)).toBe('DONE');
    expect((await read(requestId)).status).toBe('DONE');
  });

  it('goes back to the queue for its second attempt when the embedding provider is down', async () => {
    await index(f.publicChannelId, [(await send(f.publicChannelId, 'words')).id]);
    embeddings.failures = [{ status: 503 }];
    const requestId = await ask();

    await expect(run(requestId)).rejects.toThrow('ai.provider_unreachable');
    expect((await read(requestId)).status).toBe('QUEUED');
    expect(await run(requestId)).toBe('DONE');
    expect(model.bodies).toHaveLength(1);
  });

  it('is refused to a support session, and nothing is stored', async () => {
    const header = await impersonate(stand, await member(f));

    const refused = await call('POST', '', header, question());
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'impersonation.read_only' });
    expect(await stand.prisma.aiRequest.count()).toBe(0);
  });
});

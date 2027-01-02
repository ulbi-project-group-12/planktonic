// A catch-up of one channel (UL-405) on real Postgres and Redis: from the POST to the stored summary,
// with the worker's own handler and chain against a fake OpenAI-compatible server. Run with
// `pnpm test:integration`.
//
// The fake records every request, so "the text did not leave the server" is checked on what it got.
import { ownProvidersStub } from '../../src/modules/ai/ai-own-provider.testing.js';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../src/core/access/access.service.js';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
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
import { AiTokenBudget } from '../../src/modules/ai/ai-token-budget.js';
import { noModelRests } from '../../src/modules/ai/ai-model-rest.testing.js';
import { CatchupHandler } from '../../src/modules/ai/handlers/catchup.handler.js';
import {
  AI_CATCHUP_MAX_MESSAGES,
  AI_NOTHING_MISSED_TEXT,
} from '../../src/modules/ai/handlers/catchup.prompt.js';
import { ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { AiMessageSources } from '../../src/modules/ai/sources/ai-message-sources.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { FakeChat, says } from '../fixtures/fake-chat.js';
import { exactAiRequest } from './support/ai-request.js';
import { authorization } from './support/http.js';
import { type SearchFixture, searchHelpers } from './support/search.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  rateLimits: NO_RATE_LIMITS,
});
const { fixture, member, privateChannel, conversation, send } = searchHelpers(stand);

const CHAT_MODEL = 'fake-model';
const tells = (...points: { text: string; sources: unknown[] }[]) =>
  says(JSON.stringify({ points }));
const model = new FakeChat(tells({ text: 'It is so.', sources: [1] }));

beforeAll(() => model.start());
afterAll(() => model.stop());

let gate: ProviderGate;
let bus: AiCancelBus;
let processor: AiGenerateProcessor;
let f: SearchFixture;
/** Asks; a member of the project and of the private channel. */
let reader: string;
let channelId: string;

beforeEach(async () => {
  model.reset();
  const app = stand.apps[0]!;
  const prisma = stand.prisma as unknown as PrismaService;
  const config = app.get(ConfigService);
  const access = app.get(AccessService);
  gate = app.get(ProviderGate);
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
  const sources = new AiSourcesRepository(prisma);
  bus = new AiCancelBus(config);
  processor = new AiGenerateProcessor(
    requests,
    new AiScopeAccess(requests, access),
    { publish: () => undefined } as unknown as RealtimePublisher,
    bus,
    [new CatchupHandler(sources, new AiMessageSources(sources, access), chain)],
    gate,
    new MetricsService(),
    app.get(SettingsService),
    app.get(AiTokenBudget),
    noModelRests,
  );
  f = await fixture();
  reader = await member(f);
  channelId = await privateChannel(f, [reader]);
});

afterEach(() => {
  vi.restoreAllMocks();
  bus.onApplicationShutdown();
});

const run = (requestId: string) =>
  processor.process({
    data: { requestId },
    attemptsMade: 0,
    opts: { attempts: 2 },
  } as unknown as Job<AiGenerateJob>);

async function call(method: string, path: string, userId: string, json?: object) {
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

const catchup = (afterSeq?: string, channel = channelId) => ({
  kind: 'CATCHUP',
  scope: { type: 'CHANNEL', workspaceSlug: f.slug, channelId: channel },
  clientRequestId: randomUUID(),
  ...(afterSeq === undefined ? {} : { afterSeq }),
});

async function ask(afterSeq?: string): Promise<string> {
  const { status, body } = await call('POST', '', reader, catchup(afterSeq));
  expect(status).toBe(201);
  return exactAiRequest(body).id;
}

const read = async (requestId: string) =>
  exactAiRequest((await call('GET', `/${requestId}`, reader)).body);
const rowOf = (id: string) => stand.prisma.aiRequest.findUniqueOrThrow({ where: { id } });

const leave = () => stand.prisma.channelMember.deleteMany({ where: { channelId, userId: reader } });
/** The text is left in place to prove that the tombstone alone keeps it out. */
const remove = (id: string) =>
  stand.prisma.message.update({ where: { id }, data: { deletedAt: new Date() } });

/** A message of the reader; `send` writes as somebody else. */
async function own(body: string) {
  const sent = await send(channelId, body);
  await stand.prisma.message.update({ where: { id: sent.id }, data: { authorId: reader } });
  return sent;
}

async function reply(parentId: string, body: string): Promise<void> {
  await stand.prisma.message.create({
    data: {
      ...{ channelId, authorId: DEFAULT_AUTHOR_ID, clientMsgId: randomUUID() },
      ...{ body, bodyText: body, parentId, threadSeq: 1 },
    },
  });
  await stand.prisma.message.update({ where: { id: parentId }, data: { replyCount: 1 } });
}

/** The counters of the reader's day: one key each, as they have asked today only. */
async function counted(prefix: 'ai:budget' | 'ai:requests'): Promise<(string | null)[]> {
  const keys = await stand.redis.keys(`${prefix}:u:${reader}:*`);
  return Promise.all(keys.map((key) => stand.redis.get(key)));
}

describe('POST of a catch-up (UL-405)', () => {
  it('answers 404 for a private channel the caller is not in, and stores nothing', async () => {
    await send(channelId, 'private words');
    const outsider = await member(f);

    for (const afterSeq of [undefined, '0', '1']) {
      const { status, body } = await call('POST', '', outsider, catchup(afterSeq));
      expect(status).toBe(404);
      expect(body).toMatchObject({ code: 'channel.not_found' });
      expect(JSON.stringify(body)).not.toMatch(/afterSeq|private/);
    }
    expect(await stand.prisma.aiRequest.count()).toBe(0);
  });

  it('answers 400 for a direct and a group conversation, and 404 to who is not in it', async () => {
    const outsider = await member(f);
    const dm = await conversation(f, 'DM', [reader]);
    const group = await conversation(f, 'GROUP', [reader, await member(f)]);

    for (const conversationId of [dm, group]) {
      const refused = await call('POST', '', reader, catchup('0', conversationId));
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({
        code: 'validation.failed',
        issues: [{ path: 'scope', code: 'validation.invalid_value' }],
      });
      expect((await call('POST', '', outsider, catchup('0', conversationId))).status).toBe(404);
    }
    expect(await stand.prisma.aiRequest.count()).toBe(0);
  });

  it('takes no position that is not a number of the sequence', async () => {
    for (const afterSeq of ['-1', '1e3', '9223372036854775808']) {
      expect((await call('POST', '', reader, catchup(afterSeq))).status).toBe(400);
    }
  });

  it('stores the read pointer when no position is sent, and keeps it as it moves on', async () => {
    const [old, missed] = [await send(channelId, 'old words'), await send(channelId, 'new words')];
    const lastReadSeq = BigInt(old.seq);
    await stand.prisma.channelReadState.create({
      data: { userId: reader, channelId, lastReadSeq },
    });
    const requestId = await ask();
    // The channel is on screen meanwhile.
    await stand.prisma.channelReadState.update({
      where: { userId_channelId: { userId: reader, channelId } },
      data: { lastReadSeq: BigInt(missed.seq) },
    });

    expect((await read(requestId)).afterSeq).toBe(old.seq);
    expect(await run(requestId)).toBe('DONE');
    expect(model.bodies[0]).toContain('new words');
    expect(model.bodies[0]).not.toContain('old words');
  });

  it('starts from the beginning for who has read nothing', async () => {
    expect((await read(await ask())).afterSeq).toBe('0');
  });
});

describe('a catch-up that runs', () => {
  it('summarizes only what came after the position, with links to the messages', async () => {
    const before = await send(channelId, 'earlier words');
    const first = await send(channelId, 'We ship on Friday');
    const deleted = await send(channelId, 'deleted words');
    const pull = await send(channelId, 'pull request words');
    const forward = await send(channelId, 'the note');
    await reply(first.id, 'reply words');
    await remove(deleted.id);
    await stand.prisma.message.update({ where: { id: pull.id }, data: { kind: 'GITHUB' } });
    await stand.prisma.message.update({
      where: { id: forward.id },
      data: {
        forwardedBody: 'direct words',
        forwardedChannelId: await conversation(f, 'DM', [reader]),
      },
    });
    model.script(
      CHAT_MODEL,
      tells(
        { text: 'The launch is on Friday [2], see [this](https://evil.test/a).', sources: [1, 9] },
        { text: 'Invented.', sources: [9] },
        { text: 'There is a note.', sources: ['2'] },
      ),
    );

    const requestId = await ask(before.seq);
    expect(await run(requestId)).toBe('DONE');

    expect(model.bodies).toHaveLength(1);
    expect(model.bodies[0]).toContain('We ship on Friday');
    expect(model.bodies[0]).toContain('the note');
    expect(model.bodies[0]).not.toMatch(
      /earlier words|deleted words|pull request words|direct words|reply words/,
    );
    const shown = await read(requestId);
    const citation = (n: number, { id }: { id: string }, text: string) => ({
      ...{ n, sourceType: 'MESSAGE', sourceId: id, state: 'AVAILABLE', text },
      url: `/workspaces/${f.slug}/channels/${channelId}?message=${id}`,
    });
    expect(shown).toMatchObject({ status: 'DONE', afterSeq: before.seq });
    expect(shown.result).toEqual({
      text: '- The launch is on Friday, see this. [1]\n- There is a note. [2]',
      sufficient: true,
      citations: [citation(1, first, 'We ship on Friday'), citation(2, forward, 'the note')],
      // The message about a pull request was missed too, and is not covered.
      catchup: { afterSeq: before.seq, toSeq: forward.seq, missed: 3, covered: 2 },
    });
    const row = await rowOf(requestId);
    expect(row).toMatchObject({ model: CHAT_MODEL, tokensIn: 70, tokensOut: 30 });
    expect(row.params).toEqual({ afterSeq: before.seq });
    expect(row.result).toMatchObject({ readScope: { channelIds: [channelId], projectIds: [] } });
    expect(await counted('ai:budget')).toEqual(['100']);
  });

  it('asks no model when only deleted messages and replies came, and gives the tokens back', async () => {
    const root = await send(channelId, 'We ship on Friday');
    await remove((await send(channelId, 'deleted words')).id);
    await reply(root.id, 'reply words');

    const requestId = await ask(root.seq);
    expect(await counted('ai:budget')).not.toEqual(['0']);
    expect(await run(requestId)).toBe('DONE');

    expect(model.bodies).toHaveLength(0);
    expect((await read(requestId)).result).toEqual({
      text: AI_NOTHING_MISSED_TEXT.en,
      sufficient: false,
      citations: [],
      catchup: { afterSeq: root.seq, toSeq: root.seq, missed: 0, covered: 0 },
    });
    expect(await rowOf(requestId)).toMatchObject({ model: null, tokensIn: 0, tokensOut: 0 });
    expect(await counted('ai:budget')).toEqual(['0']);
    // It was asked all the same.
    expect(await counted('ai:requests')).toEqual(['1']);
  });

  it('takes the messages of the reader as context, and counts them nowhere', async () => {
    const mine = await own('When do we ship?');
    const missed = await send(channelId, 'We ship on Friday');
    await own('Thanks');
    model.script(
      CHAT_MODEL,
      tells({ text: 'It is Friday.', sources: [1, 2] }, { text: 'You said thanks.', sources: [3] }),
    );

    const requestId = await ask('0');
    expect(await run(requestId)).toBe('DONE');
    for (const text of ['When do we ship?', 'We ship on Friday', 'Thanks']) {
      expect(model.bodies[0]).toContain(text);
    }
    expect((await read(requestId)).result).toMatchObject({
      text: '- It is Friday. [1][2]',
      citations: [{ sourceId: mine.id }, { sourceId: missed.id }],
      catchup: { afterSeq: '0', toSeq: missed.seq, missed: 1, covered: 1 },
    });
  });

  it.each([
    ['nothing else came', false],
    ['what others wrote is deleted', true],
  ])('asks no model for the messages of the reader alone: %s', async (_name, deleted) => {
    if (deleted) await remove((await send(channelId, 'deleted words')).id);
    await own('my words');

    const requestId = await ask('0');
    expect(await run(requestId)).toBe('DONE');
    expect(model.bodies).toHaveLength(0);
    expect((await read(requestId)).result).toEqual({
      text: AI_NOTHING_MISSED_TEXT.en,
      sufficient: false,
      citations: [],
      catchup: { afterSeq: '0', toSeq: '0', missed: 0, covered: 0 },
    });
    expect(await counted('ai:budget')).toEqual(['0']);
  });

  it('keeps what was missed when the reader wrote more than the limit since', async () => {
    const mine = AI_CATCHUP_MAX_MESSAGES + 3;
    await stand.prisma.message.createMany({
      data: Array.from({ length: mine + 1 }, (_, n) => ({
        ...{ channelId, clientMsgId: randomUUID(), seq: BigInt(n + 1) },
        ...{ authorId: n === 0 ? DEFAULT_AUTHOR_ID : reader },
        ...{ body: `w${String(n + 1)}.`, bodyText: `w${String(n + 1)}.` },
      })),
    });
    const requestId = await ask('0');
    expect(await run(requestId)).toBe('DONE');
    expect(model.bodies[0]).toContain('w1.');
    expect(model.bodies[0]).toContain(`w${String(mine + 1)}.`);
    expect(model.bodies[0]).not.toContain('w2.');
    expect((await read(requestId)).result?.catchup).toEqual({
      ...{ afterSeq: '0', toSeq: '1' },
      ...{ missed: 1, covered: 1 },
    });
  });

  it('finds nothing after a position past the last message', async () => {
    await send(channelId, 'words');
    const requestId = await ask('9223372036854775807');
    expect(await run(requestId)).toBe('DONE');
    expect(model.bodies).toHaveLength(0);
    expect((await read(requestId)).result?.catchup).toMatchObject({ missed: 0 });
  });

  it('reads the newest messages when more were missed than fit, and says so', async () => {
    const count = AI_CATCHUP_MAX_MESSAGES + 3;
    await stand.prisma.message.createMany({
      data: Array.from({ length: count }, (_, n) => ({
        ...{ channelId, authorId: DEFAULT_AUTHOR_ID, clientMsgId: randomUUID() },
        ...{ seq: BigInt(n + 1), body: `w${String(n + 1)}.`, bodyText: `w${String(n + 1)}.` },
      })),
    });
    const requestId = await ask('0');
    expect(await run(requestId)).toBe('DONE');

    const { catchup: covers } = (await read(requestId)).result!;
    expect(covers).toMatchObject({ toSeq: String(count), missed: count });
    // As many as the ceiling of a prompt takes, up to the limit.
    expect(covers!.covered).toBeLessThanOrEqual(AI_CATCHUP_MAX_MESSAGES);
    expect(model.bodies[0]).toContain(`w${String(count)}.`);
    expect(model.bodies[0]).toContain(`w${String(count - covers!.covered + 1)}.`);
    expect(model.bodies[0]).not.toContain(`w${String(count - covers!.covered)}.`);
  });

  it('sends the text as it is after an edit and a deletion during the run', async () => {
    const [edited, deleted] = [await send(channelId, 'first text'), await send(channelId, 'gone')];
    const { findSourceMessages } = AiSourcesRepository.prototype;
    let reads = 0;
    vi.spyOn(AiSourcesRepository.prototype, 'findSourceMessages').mockImplementation(
      async function (this: AiSourcesRepository, ...args) {
        const rows = await findSourceMessages.apply(this, args);
        reads += 1;
        if (reads === 1) {
          await remove(deleted.id);
          await stand.prisma.message.update({
            where: { id: edited.id },
            data: { body: 'second text', bodyText: 'second text' },
          });
        }
        return rows;
      },
    );

    const requestId = await ask('0');
    expect(await run(requestId)).toBe('DONE');
    expect(model.bodies[0]).toContain('second text');
    expect(model.bodies[0]).not.toMatch(/first text|gone/);
    expect((await read(requestId)).result?.catchup).toMatchObject({ missed: 1, covered: 1 });
  });

  it('ends in ERROR for a row without a position, as an older api stores it', async () => {
    await send(channelId, 'words');
    const requestId = await ask('0');
    await stand.prisma
      .$executeRaw`UPDATE ai_requests SET params = NULL WHERE id = ${requestId}::uuid`;

    expect(await run(requestId)).toBe('ERROR');
    expect(model.bodies).toHaveLength(0);
    const shown = await read(requestId);
    expect(shown).toMatchObject({ status: 'ERROR', error: { code: 'ai.generation_failed' } });
    expect(shown).not.toHaveProperty('afterSeq');
    expect(await counted('ai:budget')).toEqual(['0']);
  });
});

describe('a catch-up of a channel its author is removed from', () => {
  beforeEach(async () => {
    await send(channelId, 'private words');
  });

  it('sends nothing when it happened while the job waited', async () => {
    const requestId = await ask('0');
    await leave();

    expect(await run(requestId)).toBe('ERROR');
    expect(model.bodies).toHaveLength(0);
    expect(await read(requestId)).toMatchObject({
      status: 'ERROR',
      result: null,
      error: { code: 'ai.generation_failed' },
    });
  });

  it.each([1, 2])('sends nothing when it happens during read %i of the messages', async (nth) => {
    const { findSourceMessages } = AiSourcesRepository.prototype;
    const found: number[] = [];
    vi.spyOn(AiSourcesRepository.prototype, 'findSourceMessages').mockImplementation(
      async function (this: AiSourcesRepository, ...args) {
        const rows = await findSourceMessages.apply(this, args);
        found.push(rows.length);
        if (found.length === nth) await leave();
        return rows;
      },
    );
    const requestId = await ask('0');

    expect(await run(requestId)).toBe('ERROR');
    // The second read is the one whose texts would go out.
    expect(found).toEqual([1, nth === 1 ? 0 : 1]);
    expect(model.bodies).toHaveLength(0);
    expect(await read(requestId)).toMatchObject({ status: 'ERROR', result: null });
  });

  it('hides the summary, its counts too, until they are back', async () => {
    const sent = catchup('0');
    const { id } = exactAiRequest((await call('POST', '', reader, sent)).body);
    expect(await run(id)).toBe('DONE');
    const shown = await read(id);
    expect(shown.result).toMatchObject({ text: '- It is so. [1]', catchup: { missed: 1 } });

    await leave();
    expect(await read(id)).toMatchObject({ status: 'DONE', result: null });
    // The channel itself is out of sight, so a repeat of the POST is refused.
    expect((await call('POST', '', reader, sent)).status).toBe(404);

    await stand.prisma.channelMember.create({
      data: { channelId, userId: reader, role: 'MEMBER' },
    });
    expect(await read(id)).toEqual(shown);
  });
});

describe('a catch-up of who signs the messages about pull requests (UL-1044)', () => {
  async function pull(body: string) {
    const sent = await own(body);
    await stand.prisma.message.update({ where: { id: sent.id }, data: { kind: 'GITHUB' } });
  }

  it('counts them as missed, and sends nothing of them', async () => {
    await pull('pull request words');
    await own('my words');
    const missed = await send(channelId, 'We ship on Friday');
    await pull('more pull request words');

    const requestId = await ask('0');
    expect(await run(requestId)).toBe('DONE');
    expect(model.bodies).toHaveLength(1);
    expect(model.bodies[0]).toContain('We ship on Friday');
    expect(model.bodies[0]).toContain('my words');
    expect(model.bodies[0]).not.toContain('pull request words');
    expect((await read(requestId)).result?.catchup).toEqual({
      ...{ afterSeq: '0', toSeq: missed.seq },
      ...{ missed: 3, covered: 1 },
    });
  });

  it('does not say that nothing was missed when only they came, and asks no model', async () => {
    await pull('pull request words');

    const requestId = await ask('0');
    expect(await run(requestId)).toBe('DONE');
    expect(model.bodies).toHaveLength(0);
    const { result } = await read(requestId);
    expect(result).toMatchObject({ sufficient: false, catchup: { missed: 1, covered: 0 } });
    expect(result?.text).not.toBe(AI_NOTHING_MISSED_TEXT.en);
  });
});

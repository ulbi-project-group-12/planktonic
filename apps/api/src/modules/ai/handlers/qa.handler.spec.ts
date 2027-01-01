// UL-397: what goes to the model for a question, and what the server keeps of its answer. The chain
// is the real one over a scripted model; the messages are rows a test can change between two steps.
// The path from POST to the stored answer is test/integration/ai-qa.int-spec.ts.
import { ownProvidersStub } from '../ai-own-provider.testing.js';
import { Logger } from '@nestjs/common';
import { APIError } from 'openai';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { AiResult } from '@app/contracts';
import type { AccessService } from '../../../core/access/access.service.js';
import {
  AiAccessLostError,
  AiAfterAnswerError,
  AiEmbedFailedError,
  AiEmbedNotConfiguredError,
  AiResponseInvalidError,
  AiSearchTimeoutError,
} from '../ai-errors.js';
import { AiTokensSpentError, rootOf, spentTokens } from '../ai-failure.js';
import type { AiModelBreaker } from '../ai-model-breaker.js';
import { AiModelChain } from '../ai-model-chain.js';
import type { AiProvider } from '../ai-provider.js';
import type { AiRequestRow } from '../ai-requests.repository.js';
import type { AiSourcesRepository } from '../ai-sources.repository.js';
import { AiDisabledError } from '../ai-switch.js';
import { AI_CHAT_GATE_KEY, ProviderGateBusyError } from '../provider-gate.js';
import type { AiRetrievalHit } from '../retrieval/ai-retrieval.repository.js';
import type { AiRetrievalRequest, AiRetrievalService } from '../retrieval/ai-retrieval.service.js';
import * as answerText from '../sources/ai-answer-text.js';
import { AiDecisionSources } from '../sources/ai-decision-sources.js';
import { AiMessageSources } from '../sources/ai-message-sources.js';
import { AiTaskSources } from '../sources/ai-task-sources.js';
import { QaHandler } from './qa.handler.js';
import {
  AI_NOT_ENOUGH_TEXT,
  AI_QA_MAX_CHARS,
  AI_QA_MAX_DISTANCE,
  AI_QA_MAX_SOURCES,
} from './qa.prompt.js';

type Row = Awaited<ReturnType<AiSourcesRepository['findSourceMessages']>>[number];
type TaskSourceRow = Awaited<ReturnType<AiSourcesRepository['findSourceTasks']>>[number];

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const row = (n: number, bodyText: string, channelId = 'c1'): Row => ({
  id: id(n),
  channelId,
  bodyText,
  forwardedBody: null,
  createdAt: new Date('2026-12-01T10:00:00Z'),
  author: { name: 'Anna' },
  channel: { name: 'general', projectId: 'p1' },
});
/** Of the vector branch; without a distance, of the text branch alone. */
const hitAt = (distance: number | null, ...numbers: number[]) =>
  ({
    sourceType: 'CHANNEL_WINDOW',
    messageIds: numbers.map(id),
    distance,
    matchesText: distance === null,
  }) as unknown as AiRetrievalHit;
const hit = (...numbers: number[]) => hitAt(0.5, ...numbers);
const taskRow = (n: number, title: string, projectId = 'p1'): TaskSourceRow => ({
  id: id(n),
  number: n,
  title,
  description: '',
  blockedReason: 'the vendor is silent',
  projectId,
  project: { key: 'WEB' },
  column: { name: 'In progress' },
});
const taskHit = (n: number) =>
  ({
    sourceType: 'TASK',
    sourceId: id(n),
    messageIds: [],
    distance: 0.5,
    matchesText: false,
  }) as unknown as AiRetrievalHit;

type DecisionSourceRow = Awaited<ReturnType<AiSourcesRepository['findSourceDecisions']>>[number];
const decisionRow = (n: number, title: string, projectId = 'p1'): DecisionSourceRow => ({
  id: id(n),
  title,
  body: 'It is small',
  status: 'SUPERSEDED',
  supersedeReason: null,
  createdAt: new Date('2026-12-01T10:00:00Z'),
  projectId,
});
/** A hit of a source that is read by its own id. */
const sourceHit = (sourceType: 'DECISION', n: number) =>
  ({ ...taskHit(n), sourceType }) as AiRetrievalHit;
const answerHit = (n: number) => ({ ...hit(n), sourceType: 'STANDUP_ANSWER' }) as AiRetrievalHit;

const request = {
  id: 'request-1',
  userId: 'u',
  workspaceId: 'w',
  projectId: null,
  channelId: null,
  rootMessageId: null,
  question: 'Why this library?',
  priority: 1,
  createdAt: new Date(),
} as unknown as AiRequestRow;

const NOT_ENOUGH = {
  result: { text: AI_NOT_ENOUGH_TEXT.en, sufficient: false, citations: [] },
  readScope: { channelIds: [], projectIds: [] },
};
const cited = (n: number, message = n) => ({
  n,
  sourceType: 'MESSAGE',
  sourceId: id(message),
  state: 'NO_ACCESS',
});

function setup({
  rows = [row(1, 'It is small'), row(2, 'And fast')],
  hits = [hit(...Array.from(rows, (_row, index) => index + 1))],
  answer = { answer: 'Because [1].', citations: [1], sufficient: true },
  locale = null,
  tasks = [],
  decisions = [],
}: {
  rows?: Row[];
  hits?: AiRetrievalHit[];
  answer?: object;
  locale?: string | null;
  tasks?: TaskSourceRow[];
  decisions?: DecisionSourceRow[];
} = {}) {
  /** What the database and the access rules say now. */
  const now = { rows, channels: ['c1', 'c2'], tasks, decisions, projects: ['p1'] };
  const search = vi.fn<(request: AiRetrievalRequest) => Promise<AiRetrievalHit[]>>(
    async ({ confirmSend }) => {
      await confirmSend();
      return hits;
    },
  );
  const findSourceMessages = vi.fn<AiSourcesRepository['findSourceMessages']>(
    (_workspaceId, channelIds, ids) =>
      Promise.resolve(
        now.rows.filter((one) => channelIds.includes(one.channelId) && ids.includes(one.id)),
      ),
  );
  const findUserLocale = vi.fn<AiSourcesRepository['findUserLocale']>().mockResolvedValue(locale);
  const repository = { findSourceMessages, findUserLocale } as unknown as AiSourcesRepository;
  const sources = new AiMessageSources(repository, {
    listReadableChannelIds: () => Promise.resolve(now.channels),
  } as unknown as AccessService);
  const taskSources = new AiTaskSources(
    {
      findSourceTasks: (_workspaceId: string, projectIds: string[], ids: string[]) =>
        Promise.resolve(
          now.tasks.filter((one) => projectIds.includes(one.projectId) && ids.includes(one.id)),
        ),
    } as unknown as AiSourcesRepository,
    {
      listContentReadableProjectIds: () => Promise.resolve(now.projects),
    } as unknown as AccessService,
  );
  const decisionSources = new AiDecisionSources(
    {
      findSourceDecisions: (_workspaceId: string, projectIds: string[], ids: string[]) =>
        Promise.resolve(
          now.decisions.filter((one) => projectIds.includes(one.projectId) && ids.includes(one.id)),
        ),
    } as unknown as AiSourcesRepository,
    {
      listContentReadableProjectIds: () => Promise.resolve(now.projects),
    } as unknown as AccessService,
  );
  /** The user messages that left the server. */
  const sent: string[] = [];
  /** One step for each model asked: its answer, or what it throws after it was asked. */
  const script: (object | Error)[] = [answer];
  const chat = vi.fn(async (call: Parameters<AiProvider['chat']>[0]) => {
    await call.beforeSend?.();
    const messages = typeof call.messages === 'function' ? call.messages() : call.messages;
    sent.push(messages[1]!.content);
    const step = script.shift();
    if (step instanceof Error) throw step;
    const data = call.schema.parse(step);
    return { data, model: call.model ?? 'env', tokensIn: 10, tokensOut: 5 };
  });
  const breaker = {
    enter: vi.fn().mockResolvedValue({ state: 'closed' }),
    failed: vi.fn().mockResolvedValue('closed'),
    succeeded: vi.fn().mockResolvedValue('closed'),
    release: vi.fn().mockResolvedValue(undefined),
  };
  const models = ['one', 'two'].map((modelId) => ({ provider: 'openrouter', modelId }));
  const chain = new AiModelChain(
    { gateKey: AI_CHAT_GATE_KEY, chat } as unknown as AiProvider,
    { list: () => Promise.resolve(models) } as never,
    breaker as unknown as AiModelBreaker,
    ownProvidersStub(),
  );
  const confirmReadable = vi.fn<AiRetrievalService['confirmReadable']>((_user, _workspace, used) =>
    used.every(({ channelId, projectId }) =>
      channelId === null ? now.projects.includes(projectId!) : now.channels.includes(channelId),
    )
      ? Promise.resolve()
      : Promise.reject(new AiAccessLostError()),
  );
  const handler = new QaHandler(
    { search, confirmReadable } as unknown as AiRetrievalService,
    sources,
    chain,
    repository,
    taskSources,
    decisionSources,
  );
  const controller = new AbortController();
  const confirmAccess = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const countIn = vi.fn(() => Promise.resolve());
  const run = (change: Partial<AiRequestRow> = {}) =>
    handler.run({
      request: { ...request, ...change },
      signal: controller.signal,
      deadlineAt: performance.now() + 190_000,
      confirmAccess,
      countIn,
      emitDelta: () => undefined,
    });
  return {
    run,
    now,
    search,
    confirmReadable,
    findSourceMessages,
    findUserLocale,
    sent,
    script,
    chat,
    controller,
    confirmAccess,
  };
}

let warn: MockInstance<Logger['warn']>;
beforeEach(() => {
  vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const fail = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => expect.unreachable('it should have failed'),
    (error: unknown) => error,
  );

describe('QaHandler: an answer', () => {
  it('cites the messages it was given, as pointers without text', async () => {
    const { run, sent, search, chat } = setup();

    const output = await run();

    expect(output).toEqual({
      result: { text: 'Because [1].', sufficient: true, citations: [cited(1)] },
      model: 'one',
      tokensIn: 10,
      tokensOut: 5,
      readScope: { channelIds: ['c1'], projectIds: [] },
    });
    expect(AiResult.parse(output.result)).toEqual(output.result);
    expect(sent).toEqual([
      [
        '<question>"Why this library?"</question>',
        '<source id="1">{"channel":"general","author":"Anna","at":"2026-12-01T10:00:00.000Z","text":"It is small"}</source>',
        '<source id="2">{"channel":"general","author":"Anna","at":"2026-12-01T10:00:00.000Z","text":"And fast"}</source>',
      ].join('\n'),
    ]);
    expect(search.mock.calls[0]![0]).toMatchObject({ userId: 'u', scope: { workspaceId: 'w' } });
    expect(chat.mock.calls[0]![0]).toMatchObject({ priority: 1, schemaName: 'qa_answer' });
  });

  it('asks no model when the search timed out (UL-1082)', async () => {
    const { run, search, chat } = setup();
    const timeout = new AiSearchTimeoutError();
    search.mockRejectedValue(timeout);

    expect(await fail(run())).toBe(timeout);
    expect(chat).not.toHaveBeenCalled();
  });

  it('drops a number that was not among the sources, from the list and from the text', async () => {
    const { run } = setup({
      rows: [1, 2, 3, 4, 5].map((n) => row(n, `message ${String(n)}`)),
      answer: { answer: 'So [2], as said [7].', citations: [7, 2, 0, 'x'], sufficient: true },
    });

    expect((await run()).result).toEqual({
      text: 'So [2], as said.',
      sufficient: true,
      citations: [cited(2)],
    });
  });

  it('reads "2" as 2, and adds a source only the text names', async () => {
    const { run } = setup({ answer: { answer: 'A [1].', citations: ['2'], sufficient: true } });
    expect((await run()).result.citations).toEqual([cited(2), cited(1)]);
  });

  it('gives one number to a message of two hits, in the order of the search', async () => {
    const { run, sent } = setup({ hits: [hit(2), hit(1, 2)] });

    expect((await run()).result.citations).toEqual([cited(1, 2)]);
    expect(sent[0]!.match(/<source id/g)).toHaveLength(2);
  });

  it('removes a link the model wrote', async () => {
    const answer = 'See [this](https://evil.test/?q=1) [1].';
    const { run } = setup({ answer: { answer, citations: [], sufficient: true } });
    expect((await run()).result.text).toBe('See this [1].');
  });

  it('keeps the whole prompt under its limit, whatever the texts are', async () => {
    const rows = Array.from({ length: 200 }, (_, n) => row(n + 1, '<"'.repeat(2_000)));
    const { run, sent, chat } = setup({ rows });

    await run({ question: '<'.repeat(2_000) });

    const { messages } = chat.mock.calls[0]![0];
    const all = (typeof messages === 'function' ? messages() : messages).map((m) => m.content);
    expect(all.join('').length).toBeLessThanOrEqual(AI_QA_MAX_CHARS);
    expect(sent[0]!.match(/<source id/g)!.length).toBeGreaterThan(1);
  });

  it('asks for an answer to the question alone (UL-1088)', async () => {
    const { run, chat } = setup({ rows: [row(1, 'a')] });
    await run();
    const { messages } = chat.mock.calls[0]![0];
    const [system] = typeof messages === 'function' ? messages() : messages;
    expect(system!.content).toContain('Answer only what was asked, without neighbouring facts.');
  });

  it('reads at most the limit of messages', async () => {
    const { run, sent } = setup({ rows: Array.from({ length: 200 }, (_, n) => row(n + 1, 'a')) });
    await run();
    expect(sent[0]!.match(/<source id/g)).toHaveLength(AI_QA_MAX_SOURCES);
  });

  it('gives each of the six leading hits room for its message with the exact word', async () => {
    const talk = 'long talk about the thing '.repeat(24);
    // Six windows of twenty; two or three of them fill a prompt. The key is in the very last message.
    const rows = Array.from({ length: 120 }, (_, n) =>
      row(n + 1, `#${String(n + 1)}# ${n === 119 ? `PLAT-123 is late, ${talk}` : talk}`),
    );
    const hits = Array.from({ length: 6 }, (_, window) =>
      hit(...Array.from({ length: 20 }, (_one, n) => window * 20 + n + 1)),
    );
    const { run, sent } = setup({ rows, hits });

    await run({ question: 'What is the status of the plat-123 thing?' });

    expect(sent[0]).toContain('PLAT-123 is late');
    const shown = [...sent[0]!.matchAll(/#(\d+)#/g)].map((match) => Number(match[1]));
    expect(new Set(shown.map((n) => Math.ceil(n / 20)))).toEqual(new Set([1, 2, 3, 4, 5, 6]));
    // The order of the search stays, and the room is used up.
    expect(shown).toEqual(shown.toSorted((a, b) => a - b));
    expect(sent[0]!.length).toBeGreaterThan(AI_QA_MAX_CHARS * 0.8);
  });

  /** Six hits of twenty messages, numbered through, with these in the place of some. */
  const windowsOf = (text: string, special: Record<number, Row>) => ({
    rows: Array.from({ length: 120 }, (_, n) => special[n + 1] ?? row(n + 1, text)),
    hits: Array.from({ length: 6 }, (_, window) =>
      hit(...Array.from({ length: 20 }, (_one, n) => window * 20 + n + 1)),
    ),
  });

  it('keeps the best hit when its only message is longer than its share', async () => {
    const long = { ...row(1, `BEST ${'<'.repeat(400)}`), forwardedBody: 'far '.repeat(600) };
    const { rows, hits } = windowsOf('long talk about the thing '.repeat(24), { 1: long });
    hits[0] = hit(1);
    const { run, sent } = setup({ rows, hits });

    await run();

    expect(sent[0]).toContain('BEST');
    // More than a sixth of the prompt, and the five others still have their messages.
    expect(/<source id="1">.*<\/source>/.exec(sent[0]!)![0].length).toBeGreaterThan(
      AI_QA_MAX_CHARS / 6,
    );
    expect(sent[0]!.match(/<source id/g)!.length).toBeGreaterThan(10);
    expect(sent[0]!.length).toBeLessThanOrEqual(AI_QA_MAX_CHARS);
  });

  it('prefers the message with the key to one with the short words of the question', async () => {
    // Long enough for one message in a share; "whatever" and "offer" hold the short words inside.
    const talk = 'whatever they offer '.repeat(85);
    const { rows, hits } = windowsOf(talk, {
      5: row(5, `What of it for us ${talk}`),
      20: row(20, `PLAT-123 is late ${talk}`),
    });
    const { run, sent } = setup({ rows, hits });

    await run({ question: 'What of PLAT-123 for us?' });

    expect(sent[0]).toContain('PLAT-123 is late');
    expect(sent[0]).not.toContain('What of it for us');
  });

  it('goes on with the hits after the leading ones while there is room', async () => {
    const rows = Array.from({ length: 7 }, (_, n) => row(n + 1, `text ${String(n + 1)}`));
    const { run, sent } = setup({ rows, hits: rows.map((_row, n) => hit(n + 1)) });

    await run();
    expect(sent[0]).toContain('text 7');
  });

  it('names the channels the texts came from', async () => {
    const { run } = setup({ rows: [row(1, 'a', 'c1'), row(2, 'b', 'c2'), row(3, 'c', 'c1')] });
    expect((await run()).readScope).toEqual({ channelIds: ['c1', 'c2'], projectIds: [] });
  });
});

describe('QaHandler: not enough', () => {
  it('asks no model when the search finds nothing', async () => {
    const { run, chat } = setup({ hits: [] });

    expect(await run()).toEqual({ ...NOT_ENOUGH, model: null, tokensIn: 0, tokensOut: 0 });
    expect(chat).not.toHaveBeenCalled();
  });

  it('sends nothing when no found message can be read any more', async () => {
    const { run, sent, now } = setup();
    now.rows = [];

    expect(await run()).toEqual({ ...NOT_ENOUGH, model: null, tokensIn: 0, tokensOut: 0 });
    expect(sent).toEqual([]);
  });

  it('keeps the tokens of a first model when the sources go before the second', async () => {
    const { run, sent, now, script } = setup();
    script.unshift(new AiResponseInvalidError('not_json', 'one', 7, 3));
    const { rows } = now;
    Object.defineProperty(now, 'rows', { get: () => (sent.length === 0 ? rows : []) });

    expect(await run()).toEqual({ ...NOT_ENOUGH, model: 'one', tokensIn: 7, tokensOut: 3 });
    expect(sent).toHaveLength(1);
  });

  it('says that a model before did not count its tokens when the sources go (UL-386)', async () => {
    const { run, now, chat } = setup();
    const failed = new AiTokensSpentError('one', 150, 0, {
      cause: new AiResponseInvalidError('not_json', 'one', 0, 0),
      unmetered: true,
    });
    chat.mockImplementationOnce(() => {
      now.rows = [];
      return Promise.reject(failed);
    });

    await expect(run()).resolves.toEqual({
      ...NOT_ENOUGH,
      model: 'one',
      tokensIn: 150,
      tokensOut: 0,
      unmetered: true,
    });
  });

  it('asks no model when every hit is farther than the threshold', async () => {
    const hits = [hitAt(AI_QA_MAX_DISTANCE + 0.001, 1), hitAt(2, 2)];
    const { run, chat, findSourceMessages } = setup({ hits });

    expect(await run()).toEqual({ ...NOT_ENOUGH, model: null, tokensIn: 0, tokensOut: 0 });
    expect(chat).not.toHaveBeenCalled();
    expect(findSourceMessages).not.toHaveBeenCalled();
  });

  it.each([
    ['a hit exactly at the threshold', AI_QA_MAX_DISTANCE],
    ['a text-only hit, which has no distance', null],
  ])('keeps %s among farther ones', async (_name, distance) => {
    const { run, sent } = setup({ hits: [hitAt(2, 1), hitAt(distance, 2)] });

    await run();
    expect(sent[0]).toContain('And fast');
    expect(sent[0]).not.toContain('It is small');
  });

  it('keeps a far hit that holds a word of the question', async () => {
    const { run, sent } = setup({ hits: [hitAt(2, 1), { ...hitAt(2, 2), matchesText: true }] });

    await run();
    expect(sent[0]).toContain('And fast');
    expect(sent[0]).not.toContain('It is small');
  });

  it('reads a message that a near and a far hit hold', async () => {
    const { run, sent } = setup({ hits: [hitAt(2, 1, 2), hitAt(0.2, 1)] });

    await run();
    expect(sent[0]).toContain('It is small');
    expect(sent[0]).not.toContain('And fast');
  });

  it.each([
    [
      'the model says the sources do not answer',
      { answer: 'Maybe it is cheap [1].', citations: [1], sufficient: false },
    ],
    ['no source is named', { answer: 'It is cheap.', citations: [], sufficient: true }],
    [
      'no named source is one of the prompt',
      { answer: 'It is cheap [9].', citations: [9, 'x'], sufficient: true },
    ],
    ['only code holds a number', { answer: 'Take `list[1]`.', citations: [], sufficient: true }],
  ])('is the result when %s, with the tokens of the call', async (_name, answer) => {
    const { run } = setup({ answer });

    expect(await run()).toEqual({ ...NOT_ENOUGH, model: 'one', tokensIn: 10, tokensOut: 5 });
  });

  it('is the result when the second model of the chain does not know, with both calls', async () => {
    const { run, script } = setup({
      answer: { answer: 'No idea [1].', citations: [1], sufficient: false },
    });
    script.unshift(new AiResponseInvalidError('not_json', 'one', 7, 3));

    expect(await run()).toEqual({ ...NOT_ENOUGH, model: 'two', tokensIn: 17, tokensOut: 8 });
  });

  it('keeps that the tokens are not all counted', async () => {
    const { run, chat } = setup();
    chat.mockImplementationOnce(async (call) => {
      await call.beforeSend?.();
      return {
        data: { answer: '', citations: [], sufficient: false },
        model: 'one',
        tokensIn: 10,
        tokensOut: 0,
        unmetered: true,
      };
    });

    expect(await run()).toMatchObject({ ...NOT_ENOUGH, tokensIn: 10, unmetered: true });
  });

  it.each([
    ['ru', 'Why this library?', 'ru'],
    ['en', '\u041F\u043E\u0447\u0435\u043C\u0443?', 'en'],
    [null, 'Why \u044D\u0442\u0430 library?', 'ru'],
    [null, 'Why this library?', 'en'],
    [null, '42 \u2014 ?! \u{1F600}', 'en'],
    // A Cyrillic sign that is no letter.
    [null, 'What does \u0482 mean?', 'en'],
    ['de', '\u041F\u043E\u0447\u0435\u043C\u0443?', 'ru'],
  ] as const)('speaks the language of an account with %s, asked %j: %s', async (...row) => {
    const [locale, question, language] = row;
    const { run, findUserLocale } = setup({ hits: [], locale });

    expect((await run({ question })).result.text).toBe(AI_NOT_ENOUGH_TEXT[language]);
    expect(findUserLocale).toHaveBeenCalledExactlyOnceWith('u');
  });

  it.each(['no readable source', 'the model says no'])('speaks it after %s too', async (way) => {
    const answer = { answer: '', citations: [], sufficient: false };
    const { run, now } = setup({ locale: 'ru', answer });
    if (way === 'no readable source') now.rows = [];

    expect((await run()).result.text).toBe(AI_NOT_ENOUGH_TEXT.ru);
  });

  it('is the result for an answer without a word left', async () => {
    const answer = { answer: ' https://evil.test ', citations: [1], sufficient: true };
    const { run } = setup({ answer });
    expect(await run()).toEqual({ ...NOT_ENOUGH, model: 'one', tokensIn: 10, tokensOut: 5 });
  });
});

describe('QaHandler: what changes on the way', () => {
  it('sends an edited message with its new text, and no deleted one', async () => {
    const { run, sent, now, search } = setup();
    search.mockImplementation(() => {
      now.rows = [row(2, 'And slow')];
      return Promise.resolve([hit(1, 2)]);
    });

    expect((await run()).result.citations).toEqual([cited(1, 2)]);
    expect(sent[0]).toContain('And slow');
    expect(sent[0]).not.toMatch(/It is small|And fast/);
  });

  it('leaves out the messages of a channel lost after the search', async () => {
    const { run, sent, now, search } = setup({ rows: [row(1, 'open'), row(2, 'closed', 'c2')] });
    search.mockImplementation(() => {
      now.channels = ['c1'];
      return Promise.resolve([hit(1, 2)]);
    });

    expect((await run()).readScope?.channelIds).toEqual(['c1']);
    expect(sent[0]).not.toContain('closed');
  });

  it('reads anew for the next model, and takes the numbers of that prompt', async () => {
    const { run, sent, now, script } = setup();
    script.unshift(APIError.generate(503, {}, 'down', new Headers()));
    const { rows } = now;
    Object.defineProperty(now, 'rows', { get: () => (sent.length === 0 ? rows : [rows[1]]) });

    const { model, result } = await run();
    expect(model).toBe('two');
    expect(result.citations).toEqual([cited(1, 2)]);
    expect(sent[1]).not.toContain('It is small');
  });

  it.each([0, 1])('sends nothing when a channel is lost during read %i', async (already) => {
    const { run, now, sent, script, findSourceMessages } = setup({
      rows: [row(1, 'open'), row(2, 'closed', 'c2')],
    });
    script.unshift(new AiResponseInvalidError('not_json', 'one', 7, 3));
    const read = findSourceMessages.getMockImplementation()!;
    findSourceMessages.mockImplementation(async (...args) => {
      const rows = await read(...args);
      if (sent.length === already) now.channels = ['c1'];
      return rows;
    });

    const error = await fail(run());
    expect(rootOf(error)).toBeInstanceOf(AiAccessLostError);
    expect(sent).toHaveLength(already);
  });

  it('asks about the sources of the prompt before the last check', async () => {
    const { run, confirmReadable, confirmAccess } = setup();
    confirmReadable.mockImplementation(() => {
      // Once before the question was embedded.
      expect(confirmAccess).toHaveBeenCalledTimes(1);
      return Promise.resolve();
    });
    await run();
    expect(confirmReadable).toHaveBeenCalledExactlyOnceWith('u', 'w', [
      expect.objectContaining({ channelId: 'c1', ref: { type: 'MESSAGE', id: id(1) } }),
      expect.objectContaining({ channelId: 'c1', ref: { type: 'MESSAGE', id: id(2) } }),
    ]);
    expect(confirmAccess).toHaveBeenCalledTimes(2);
  });

  it('confirms after the last read, and nothing waits before the send', async () => {
    const { run, confirmAccess, findSourceMessages, sent } = setup();
    const order: string[] = [];
    confirmAccess.mockImplementation(() => {
      order.push(`confirm after ${String(findSourceMessages.mock.calls.length)} reads`);
      // A task queued now runs before anything that waits for more than the promises in between.
      setImmediate(() => order.push(`${String(sent.length)} sent`));
      return Promise.resolve();
    });

    await run();
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toContain('confirm after 1 reads');
    expect(order.at(-1)).toBe('1 sent');
  });

  it.each([
    ['access is lost', new AiAccessLostError()],
    ['the switch goes off', new AiDisabledError()],
  ])('sends nothing when %s before the question is embedded', async (_name, error) => {
    const { run, confirmAccess, search, chat } = setup();
    confirmAccess.mockRejectedValue(error);

    expect(await fail(run())).toBe(error);
    expect(search).toHaveBeenCalledOnce();
    expect(chat).not.toHaveBeenCalled();
  });

  it.each([
    ['access is lost', new AiAccessLostError()],
    ['the switch goes off', new AiDisabledError()],
  ])('sends no source when %s before the call, even if none is left', async (_name, error) => {
    for (const left of [2, 0]) {
      const { run, confirmAccess, sent, now } = setup();
      now.rows = now.rows.slice(0, left);
      confirmAccess.mockResolvedValueOnce(undefined).mockRejectedValue(error);

      expect(await fail(run())).toBe(error);
      expect(sent).toEqual([]);
    }
  });

  it('starts from the search again on a second attempt', async () => {
    const { run, search, sent, now, script } = setup();
    script.unshift(new ProviderGateBusyError({ reason: 'cooldown', retryInMs: 5 }));
    expect(await fail(run())).toBeInstanceOf(ProviderGateBusyError);
    now.rows = [row(1, 'It is tiny')];

    await run();
    expect(search).toHaveBeenCalledTimes(2);
    expect(sent[1]).toContain('It is tiny');
  });
});

describe('QaHandler: failures', () => {
  it('lets a failure of the embedding through', async () => {
    const { run, search } = setup();
    const down = new AiEmbedFailedError('InternalServerError', 503);
    search.mockRejectedValue(down);
    expect(await fail(run())).toBe(down);
    expect(warn).not.toHaveBeenCalled();
  });

  it('says in the log that the server has no embedding provider', async () => {
    const { run, search } = setup();
    search.mockRejectedValue(new AiEmbedNotConfiguredError());

    expect(await fail(run())).toBeInstanceOf(AiEmbedNotConfiguredError);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]![0])).not.toContain('library');
  });

  it('refuses a request without a question', async () => {
    const { run, search } = setup();
    await fail(run({ question: null }));
    expect(search).not.toHaveBeenCalled();
  });

  it('asks nothing of a provider when the language cannot be read', async () => {
    const { run, findUserLocale, search, chat } = setup();
    const down = new Error('down');
    findUserLocale.mockRejectedValue(down);

    expect(await fail(run())).toBe(down);
    expect(search).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
  });

  it('keeps the tokens when the work after the answer fails', async () => {
    const { run } = setup();
    vi.spyOn(answerText, 'cleanAnswerText').mockImplementation(() => {
      throw new Error('bug');
    });

    const error = await fail(run());
    expect(error).toBeInstanceOf(AiAfterAnswerError);
    expect(spentTokens(error)).toEqual({ model: 'one', tokensIn: 10, tokensOut: 5 });
  });

  it.each(['findUserLocale', 'search', 'findSourceMessages'] as const)(
    'ends with the run while %s does not answer',
    async (slow) => {
      const parts = setup();
      parts[slow].mockReturnValue(new Promise<never>(() => undefined));
      const running = fail(parts.run());
      await vi.waitFor(() => {
        expect(parts[slow]).toHaveBeenCalled();
      });

      parts.controller.abort('timed_out');
      expect(await running).toBeInstanceOf(Error);
      expect(parts.sent).toEqual([]);
    },
  );

  it('gives the search the signal and the last check of the run', async () => {
    const { run, search, controller, confirmAccess } = setup();
    await run();
    expect(search.mock.calls[0]![0].signal).toBe(controller.signal);
    expect(search.mock.calls[0]![0].confirmSend).toBe(confirmAccess);
  });
});

describe('QaHandler: tasks (UL-391)', () => {
  const answer = { answer: 'It waits for the vendor [1].', citations: [1], sufficient: true };

  it('gives the model the live task and cites it, with its project as what was read', async () => {
    const { run, sent } = setup({
      rows: [],
      hits: [taskHit(7)],
      tasks: [taskRow(7, 'Release the app')],
      answer,
    });

    const output = await run();

    expect(sent[0]).toContain(
      '<source id="1">{"task":"WEB-7","title":"Release the app","status":"In progress","blocked":"the vendor is silent","text":""}</source>',
    );
    expect(output.result).toMatchObject({
      sufficient: true,
      citations: [{ n: 1, sourceType: 'TASK', sourceId: id(7) }],
    });
    expect(output.readScope).toEqual({ channelIds: [], projectIds: ['p1'] });
  });

  it('keeps the order of the hits across messages and tasks', async () => {
    const { run, sent } = setup({
      rows: [row(1, 'It is small')],
      hits: [taskHit(7), hit(1)],
      tasks: [taskRow(7, 'Release the app')],
      answer,
    });

    await run();

    expect(sent[0]!.indexOf('Release the app')).toBeLessThan(sent[0]!.indexOf('It is small'));
  });

  it('asks no model about a task of a project the reader may not read', async () => {
    const { run, sent } = setup({
      rows: [],
      hits: [taskHit(7)],
      tasks: [taskRow(7, 'Secret release', 'p2')],
      answer,
    });

    await expect(run()).resolves.toMatchObject(NOT_ENOUGH);
    expect(sent).toEqual([]);
  });

  it('sends nothing when the project is lost after its tasks were read', async () => {
    const { run, sent, now, confirmReadable } = setup({
      rows: [],
      hits: [taskHit(7)],
      tasks: [taskRow(7, 'Release the app')],
      answer,
    });
    const check = confirmReadable.getMockImplementation()!;
    confirmReadable.mockImplementationOnce((...args) => {
      now.projects = [];
      return check(...args);
    });

    expect(rootOf(await fail(run()))).toBeInstanceOf(AiAccessLostError);
    expect(sent).toEqual([]);
  });
});

describe('QaHandler: decisions and standup answers (UL-392)', () => {
  const answer = { answer: 'Because of its size [1].', citations: [1], sufficient: true };

  it('gives the model the live decision and cites it, with its project as what was read', async () => {
    const { run, sent } = setup({
      rows: [],
      hits: [sourceHit('DECISION', 7)],
      decisions: [decisionRow(7, 'Use the library')],
      answer,
    });

    const output = await run();

    expect(sent[0]).toContain(
      '<source id="1">{"decision":"Use the library","status":"SUPERSEDED","at":"2026-12-01T10:00:00.000Z","text":"It is small"}</source>',
    );
    expect(output.result).toMatchObject({
      sufficient: true,
      citations: [{ n: 1, sourceType: 'DECISION', sourceId: id(7) }],
    });
    expect(output.readScope).toEqual({ channelIds: [], projectIds: ['p1'] });
  });

  it('asks no model about a decision of a project the reader may not read', async () => {
    const { run, sent } = setup({
      rows: [],
      hits: [sourceHit('DECISION', 7)],
      decisions: [decisionRow(7, 'Secret', 'p2')],
      answer,
    });

    await expect(run()).resolves.toMatchObject(NOT_ENOUGH);
    expect(sent).toEqual([]);
  });

  it('cites a standup answer as one, by its reply, with the channel as what was read', async () => {
    const { run } = setup({
      rows: [row(1, 'Blocked by the certificate')],
      hits: [answerHit(1)],
      answer,
    });

    const output = await run();

    expect(output.result).toMatchObject({
      citations: [{ n: 1, sourceType: 'STANDUP_ANSWER', sourceId: id(1) }],
    });
    expect(output.readScope).toEqual({ channelIds: ['c1'], projectIds: [] });
  });

  it('keeps the end of a long standup answer, where its blocker is, within the same limit', async () => {
    const long = `Did <a lot> ${'"😀"'.repeat(900)} Blocked by the certificate`;
    const { run, sent } = setup({ rows: [row(1, long)], hits: [answerHit(1)], answer });

    await run();

    const source = /<source id="1">(.*)<\/source>/.exec(sent[0]!)![1]!;
    const { text } = JSON.parse(source) as { text: string };
    expect(text).toMatch(/^Did <a lot> [\s\S]*\n…\n[\s\S]* Blocked by the certificate$/);
    expect(text.isWellFormed()).toBe(true);
    expect(JSON.stringify(text).replaceAll('<', '\\u003c').length - 2).toBeLessThanOrEqual(2_000);
  });

  it('keeps the start of any other long text and drops its end', async () => {
    const long = `Starts here ${'x'.repeat(3_000)} ends here`;
    const { run, sent } = setup({ rows: [row(1, long)], hits: [hit(1)], answer });

    await run();

    expect(sent[0]).toContain('Starts here');
    expect(sent[0]).not.toContain('ends here');
  });

  it('asks no model about an answer of a channel the reader may not read', async () => {
    const { run, sent } = setup({ rows: [row(1, 'Secret', 'c9')], hits: [answerHit(1)], answer });

    await expect(run()).resolves.toMatchObject(NOT_ENOUGH);
    expect(sent).toEqual([]);
  });
});

// UL-382: one AiProvider against two fake OpenAI-compatible servers. Only OPENAI_BASE_URL and
// AI_CHAT_MODEL change between them; the code under test is the same.
import { Logger } from '@nestjs/common';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { APIConnectionError, APIConnectionTimeoutError, APIUserAbortError } from 'openai';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  FakeChat,
  type FakeReply,
  fails,
  failsIn200,
  moderated,
  says,
  unknownModel,
} from '../../../test/fixtures/fake-chat.js';
import { validateWorkerEnv } from '../../core/config/worker-env.js';
import { AI_CONTEXT_MAX_CHARS, AI_OUTPUT_MAX_TOKENS } from './ai-context-budget.js';
import {
  AiNotConfiguredError,
  AiPromptTooLongError,
  AiResponseInvalidError,
  AiUnsentTimeoutError,
} from './ai-errors.js';
import {
  AiModelRefusedError,
  AiModelUnavailableError,
  classifyAiFailure,
  classifyModelFailure,
  isUnmetered,
  rootOf,
  spentTokens,
} from './ai-failure.js';
import {
  AI_DEFAULT_MAX_OUTPUT_TOKENS,
  AiProvider,
  aiProviderConfigFromEnv,
} from './ai-provider.js';
import { AI_CHAT_GATE_KEY, type ProviderGate, ProviderGateBusyError } from './provider-gate.js';

// Unique and long, so a leak cannot hide behind a common word.
const PROMPT = 'unit-prompt-text-ul382-7c1e: summarise the channel';
const ANSWER = 'unit-answer-text-ul382-7c1e';

const BASE_ENV = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  S3_ENDPOINT: 'http://127.0.0.1:58333',
  S3_PUBLIC_ENDPOINT: 'https://files.example.test',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'app-dev',
  S3_ACCESS_KEY_ID: 'test-access-key',
  S3_SECRET_ACCESS_KEY: 'test-secret-key',
  OPENAI_API_KEY: 'unit-openai-key-ul382',
};

const summarySchema = z.object({ summary: z.string(), points: z.array(z.string()) });

interface Recorded {
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

type Reply = (body: Record<string, unknown>) => { status: number; json: unknown };

/** A fake OpenAI-compatible server under `prefix` that records every request. */
class FakeProvider {
  readonly requests: Recorded[] = [];
  reply: Reply;
  private server: Server | undefined;

  constructor(
    private readonly prefix: string,
    private readonly usage: { prompt_tokens: number; completion_tokens: number },
  ) {
    this.reply = this.ok({ summary: ANSWER, points: ['one'] });
  }

  ok(data: unknown, finishReason = 'stop'): Reply {
    return (body) => this.completion(body, JSON.stringify(data), finishReason);
  }

  completion(body: Record<string, unknown>, content: string | null, finishReason = 'stop') {
    return {
      status: 200,
      json: {
        id: 'chatcmpl-unit',
        object: 'chat.completion',
        created: 0,
        model: body.model,
        choices: [
          { index: 0, message: { role: 'assistant', content }, finish_reason: finishReason },
        ],
        usage: {
          ...this.usage,
          total_tokens: this.usage.prompt_tokens + this.usage.completion_tokens,
        },
      },
    };
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${String(port)}${this.prefix}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server?.close(() => {
        resolve();
      });
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    this.requests.push({ path: req.url ?? '', authorization: req.headers.authorization, body });
    const { status, json } =
      req.url === `${this.prefix}/chat/completions`
        ? this.reply(body)
        : { status: 404, json: { error: { message: 'not found' } } };
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(json));
  }
}

const openai = new FakeProvider('/v1', { prompt_tokens: 120, completion_tokens: 30 });
const openrouter = new FakeProvider('/api/v1', { prompt_tokens: 340, completion_tokens: 75 });
let openaiUrl = '';
let openrouterUrl = '';

const gate = {
  acquire: vi.fn<ProviderGate['acquire']>(),
  throttled: vi.fn<ProviderGate['throttled']>(),
  succeeded: vi.fn<ProviderGate['succeeded']>(),
  settle: vi.fn<ProviderGate['settle']>(),
};
/** The day the gate counted the call in. */
const DAY = 20_812;
const gateStub = gate as unknown as ProviderGate;

/** The provider exactly as the worker builds it: from the validated environment. */
function providerFor(env: Record<string, string>): AiProvider {
  const config = aiProviderConfigFromEnv(validateWorkerEnv({ ...BASE_ENV, ...env }));
  return new AiProvider(config, gateStub);
}

const ask = (provider: AiProvider, extra: Partial<Parameters<AiProvider['chat']>[0]> = {}) =>
  provider.chat({
    messages: [
      { role: 'system', content: 'Answer in JSON.' },
      { role: 'user', content: PROMPT },
    ],
    schema: summarySchema,
    schemaName: 'channel_summary',
    priority: 1,
    ...extra,
  });

/** Every argument of every Nest Logger call, as one string. */
function loggedText(): string {
  return [
    Logger.prototype.log,
    Logger.prototype.warn,
    Logger.prototype.error,
    Logger.prototype.debug,
    Logger.prototype.verbose,
  ]
    .flatMap((method) => vi.mocked(method).mock.calls)
    .map((call) => JSON.stringify(call))
    .join('\n');
}

beforeAll(async () => {
  openaiUrl = await openai.start();
  openrouterUrl = await openrouter.start();
});

afterAll(async () => {
  await openai.stop();
  await openrouter.stop();
});

// Every test captures the Nest logger: the log tests read it, the rest stay quiet.
beforeEach(() => {
  gate.acquire.mockReset().mockResolvedValue({ allowed: true, day: DAY });
  gate.settle.mockReset().mockResolvedValue(undefined);
  gate.throttled.mockReset().mockImplementation((_key, ms) => Promise.resolve(ms ?? 1000));
  gate.succeeded.mockReset().mockResolvedValue(undefined);
  for (const method of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    vi.spyOn(Logger.prototype, method).mockImplementation(() => undefined);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const fake of [openai, openrouter]) {
    fake.requests.length = 0;
    fake.reply = fake.ok({ summary: ANSWER, points: ['one'] });
  }
});

describe('AiProvider.chat against two OpenAI-compatible servers', () => {
  it.each([
    {
      name: 'openai-like',
      fake: openai,
      url: () => openaiUrl,
      model: 'gpt-unit-mini',
      usage: [120, 30],
    },
    {
      name: 'openrouter-like',
      fake: openrouter,
      url: () => openrouterUrl,
      model: 'nvidia/nemotron-unit:free',
      usage: [340, 75],
    },
  ])(
    'answers through the $name server, switched by env only',
    async ({ fake, url, model, usage }) => {
      const provider = providerFor({ OPENAI_BASE_URL: url(), AI_CHAT_MODEL: model });

      const result = await ask(provider);

      expect(result).toEqual({
        data: { summary: ANSWER, points: ['one'] },
        model,
        tokensIn: usage[0],
        tokensOut: usage[1],
      });
      expect(fake.requests).toHaveLength(1);
      const [request] = fake.requests;
      expect(request?.authorization).toBe(`Bearer ${BASE_ENV.OPENAI_API_KEY}`);
      expect(request?.body).toMatchObject({
        model,
        max_tokens: AI_DEFAULT_MAX_OUTPUT_TOKENS,
        messages: [
          { role: 'system', content: 'Answer in JSON.' },
          { role: 'user', content: PROMPT },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'channel_summary',
            strict: true,
            schema: {
              type: 'object',
              properties: { summary: { type: 'string' }, points: { type: 'array' } },
              required: ['summary', 'points'],
            },
          },
        },
      });
      expect(request?.body).not.toHaveProperty('reasoning');
      // The other server never saw the request.
      const other = fake === openai ? openrouter : openai;
      expect(other.requests).toHaveLength(0);
    },
  );

  it('runs beforeSend after the slot is taken, and sends nothing when it throws', async () => {
    const provider = providerFor({ OPENAI_BASE_URL: openaiUrl, AI_CHAT_MODEL: 'm' });
    const lost = new Error('lost');
    const beforeSend = vi.fn(() => {
      expect(gate.acquire).toHaveBeenCalledTimes(1);
      expect(openai.requests).toHaveLength(0);
      return Promise.reject(lost);
    });

    await expect(ask(provider, { beforeSend })).rejects.toBe(lost);

    expect(beforeSend).toHaveBeenCalledTimes(1);
    expect(openai.requests).toHaveLength(0);
  });

  it('sends the messages that beforeSend prepared, and nothing when they cannot be made', async () => {
    const provider = providerFor({ OPENAI_BASE_URL: openaiUrl, AI_CHAT_MODEL: 'm' });
    let content = 'read before the slot';
    const beforeSend = async () => {
      await Promise.resolve();
      content = 'read after the slot';
    };

    await ask(provider, { beforeSend, messages: () => [{ role: 'user', content }] });

    expect(openai.requests[0]?.body).toMatchObject({
      messages: [{ role: 'user', content: 'read after the slot' }],
    });

    const broken = new Error('no sources');
    const messages = () => {
      throw broken;
    };
    await expect(ask(provider, { messages })).rejects.toBe(broken);
    expect(openai.requests).toHaveLength(1);
    expect(gate.settle).toHaveBeenCalledTimes(1);
  });

  it('takes the model, the output cap and the reasoning effort from the call', async () => {
    const provider = providerFor({
      OPENAI_BASE_URL: openrouterUrl,
      AI_CHAT_MODEL: 'default-model',
    });

    const result = await ask(provider, {
      model: 'meta/muse-unit:free',
      maxOutputTokens: 1200,
      reasoningEffort: 'low',
    });

    expect(result.model).toBe('meta/muse-unit:free');
    expect(openrouter.requests[0]?.body).toMatchObject({
      model: 'meta/muse-unit:free',
      max_tokens: 1200,
      reasoning: { effort: 'low' },
    });
  });

  it('accepts JSON wrapped in a code fence by a model without structured output', async () => {
    openai.reply = (body) =>
      openai.completion(body, '```json\n{"summary":"fenced","points":[]}\n```');
    const provider = providerFor({ OPENAI_BASE_URL: openaiUrl, AI_CHAT_MODEL: 'local-model' });

    expect((await ask(provider)).data).toEqual({ summary: 'fenced', points: [] });
  });
});

describe('AiProvider.chat rejects a malformed answer', () => {
  const provider = () =>
    providerFor({ OPENAI_BASE_URL: openaiUrl, AI_CHAT_MODEL: 'gpt-unit-mini' });

  it('rejects JSON that does not match the schema, keeping the tokens spent', async () => {
    openai.reply = openai.ok({ summary: 42, extra: ANSWER });

    const error = await ask(provider()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AiResponseInvalidError);
    expect(error).toMatchObject({ problem: 'schema', tokensIn: 120, tokensOut: 30 });
    expect((error as Error).message).toContain('summary');
    expect((error as Error).message).not.toContain(ANSWER);
  });

  it('masks a path segment that comes from the answer, not the schema', async () => {
    openai.reply = openai.ok({ summary: 'ok', points: ['a'], scores: { [ANSWER]: 'bad' } });

    const error = await ask(provider(), {
      schema: summarySchema.extend({ scores: z.record(z.string(), z.number()) }),
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ problem: 'schema', issues: ['scores.*: invalid_type'] });
    expect((error as Error).message).not.toContain(ANSWER);
  });

  it('parses an unclosed fence in linear time and rejects it as not JSON', async () => {
    openai.reply = (body) => openai.completion(body, '```json\n' + '\n'.repeat(20_000) + 'x');
    const startedAt = performance.now();

    await expect(ask(provider())).rejects.toMatchObject({ problem: 'not_json' });
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });

  it('rejects an answer that is not JSON', async () => {
    openai.reply = (body) => openai.completion(body, `Sure! ${ANSWER}`);

    await expect(ask(provider())).rejects.toMatchObject({ problem: 'not_json' });
  });

  it('reports an answer cut off by the output cap as truncated', async () => {
    openai.reply = (body) => openai.completion(body, '{"summary":"cut', 'length');

    await expect(ask(provider())).rejects.toMatchObject({ problem: 'truncated' });
  });

  it('rejects an empty answer', async () => {
    openai.reply = (body) => openai.completion(body, null);

    await expect(ask(provider())).rejects.toMatchObject({ problem: 'empty' });
  });

  it('does not retry a 429 itself: it pauses the gate and the job waits', async () => {
    openai.reply = () => ({ status: 429, json: { error: { message: 'rate limited' } } });

    await expect(ask(provider())).rejects.toMatchObject({ reason: 'cooldown', retryInMs: 1000 });
    expect(openai.requests).toHaveLength(1);
    expect(gate.throttled).toHaveBeenCalledWith('chat:shared', undefined);
    expect(gate.succeeded).not.toHaveBeenCalled();
    expect(loggedText()).toContain('status=429 error=RateLimitError');
  });
});

describe('AiProvider.chat on a 429 of the model’s upstream (UL-548)', () => {
  const upstream429 = () => ({
    status: 429,
    json: {
      error: { message: PROMPT, code: 429, metadata: { provider_name: 'Upstream', raw: PROMPT } },
    },
  });
  const provider = () => providerFor({ OPENAI_BASE_URL: openaiUrl, AI_CHAT_MODEL: 'env-model' });

  it('names the model and leaves the key alone when the caller has another model', async () => {
    openai.reply = upstream429;

    const error = await ask(provider(), { model: 'one', fallback: true }).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(AiModelUnavailableError);
    expect(error).toMatchObject({ model: 'one', status: 429 });
    expect((error as Error).cause).toBeUndefined();
    expect(gate.throttled).not.toHaveBeenCalled();
    expect((error as Error).message).not.toContain(PROMPT);
    expect(loggedText()).not.toContain(PROMPT);
  });

  it('names its own key in both refusals', async () => {
    const config = { baseURL: openaiUrl, apiKey: 'unit-key', defaultModel: 'm' };
    const own = new AiProvider(config, gate as unknown as ProviderGate, 'chat:ws:1');
    gate.acquire.mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 5 });
    await expect(ask(own)).rejects.toMatchObject({ key: 'chat:ws:1', reason: 'minute' });

    openai.reply = () => ({ status: 429, json: { error: { message: 'rate limited' } } });
    await expect(ask(own)).rejects.toMatchObject({ key: 'chat:ws:1', reason: 'cooldown' });
  });

  it('pauses the key as before when the caller has none', async () => {
    openai.reply = upstream429;

    await expect(ask(provider())).rejects.toMatchObject({
      ...{ name: 'ProviderGateBusyError', key: AI_CHAT_GATE_KEY },
    });
    expect(gate.throttled).toHaveBeenCalledTimes(1);
  });

  it('pauses the key on its own limit, another model or not', async () => {
    openai.reply = () => ({ status: 429, json: { error: { message: 'rate limited' } } });

    await expect(ask(provider(), { fallback: true })).rejects.toBeInstanceOf(ProviderGateBusyError);
    expect(gate.throttled).toHaveBeenCalledTimes(1);
  });
});

describe('AiProvider.chat on a failure after the headers (UL-548)', () => {
  const fake = new FakeChat(says('{}'));
  const provider = () => providerFor({ OPENAI_BASE_URL: fake.baseURL, AI_CHAT_MODEL: 'm' });
  const failure = (reply: FakeReply, extra: Parameters<typeof ask>[1] = {}) => {
    fake.script('m', reply);
    return ask(provider(), extra).catch((caught: unknown) => caught);
  };
  const usage = { prompt_tokens: 40, completion_tokens: 2 };

  beforeAll(() => fake.start());
  afterAll(() => fake.stop());

  it('ends the call at its limit when its body stalls', async () => {
    const error = await failure({ ...says(ANSWER), ends: 'stalls' }, { timeoutMs: 150 });

    expect(error).toBeInstanceOf(APIConnectionTimeoutError);
    expect(classifyModelFailure(error)).toBe('timeout');
    expect(loggedText()).toContain('error=APIConnectionTimeoutError');
  });

  it.each([
    [503, 'unavailable'],
    [404, 'gone'],
  ])('keeps the status %i of an error whose body stalls', async (status, kind) => {
    const error = await failure({ ...fails(status), ends: 'stalls' }, { timeoutMs: 150 });

    expect(classifyModelFailure(error)).toBe(kind);
  });

  it('pauses the key for a 429 whose body stalls', async () => {
    const headers = { 'retry-after': '9' };
    const error = await failure({ ...fails(429), headers, ends: 'stalls' }, { timeoutMs: 150 });

    expect(error).toBeInstanceOf(ProviderGateBusyError);
    expect(gate.throttled).toHaveBeenCalledWith(expect.anything(), 9000);
  });

  it('is still a cancel when the caller stops a stalled body', async () => {
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 50);

    const error = await failure({ ...says(ANSWER), ends: 'stalls' }, { signal: controller.signal });

    expect(error).toBeInstanceOf(APIUserAbortError);
  });

  it('takes a body cut off half-way for a lost connection, without its text', async () => {
    const error = await failure({ ...says(ANSWER), ends: 'cut' });

    expect(error).toBeInstanceOf(APIConnectionError);
    expect(classifyModelFailure(error)).toBe('unavailable');
    expect((error as Error).cause).toBeUndefined();
    expect((error as Error).message).not.toContain(ANSWER);
  });

  it.each([
    ['right after the headers', ''],
    ['after spaces that keep it alive', '  \n'],
    ['half-way', '{"choices":[{"message":{"content":"half'],
  ])('a socket destroyed %s is the model’s failure, of unknown cost', async (_name, sent) => {
    const server = createServer((request, response) => {
      request.resume().on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': '5000' });
        response.flushHeaders();
        response.write(sent, () => setTimeout(() => response.destroy(), 20));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`;

    const error = await ask(providerFor({ OPENAI_BASE_URL: url, AI_CHAT_MODEL: 'm' })).catch(
      (caught: unknown) => caught,
    );
    server.close();

    expect(classifyModelFailure(error)).toBe('unavailable');
    expect(classifyAiFailure(error)).toEqual({ code: 'ai.provider_unreachable', retryable: true });
    expect(isUnmetered(spentTokens(error))).toBe(true);
  });

  it('a connection lost before any answer costs nothing', async () => {
    const error = await ask(
      providerFor({ OPENAI_BASE_URL: 'http://127.0.0.1:1/v1', AI_CHAT_MODEL: 'm' }),
    ).catch((caught: unknown) => caught);

    expect(classifyModelFailure(error)).toBe('unavailable');
    expect(isUnmetered(spentTokens(error))).toBe(false);
  });

  it('names a model whose id is gone, for the env model too', async () => {
    const error = await failure(unknownModel('m'));

    expect(error).toBeInstanceOf(AiModelRefusedError);
    expect(classifyAiFailure(error).code).toBe('ai.provider_model_not_found');
  });

  it.each([403, 200])(
    'keeps the quoted prompt out of a moderation refusal (%i)',
    async (status) => {
      const error = await failure({ ...moderated(PROMPT), status });

      expect(classifyModelFailure(error)).toBe('moderated');
      expect(classifyAiFailure(error)).toEqual({ code: 'ai.generation_failed', retryable: false });
      expect((error as Error).cause).toBeUndefined();
      expect(JSON.stringify(error) + String((error as Error).stack)).not.toContain(PROMPT);
      expect(loggedText()).not.toContain(PROMPT);
      expect(gate.throttled).not.toHaveBeenCalled();
    },
  );

  it.each([
    [502, 'unavailable', true],
    [408, 'unavailable', true],
    [404, 'gone', false],
    [403, 'other', false],
    ['odd', 'unavailable', true],
  ])('reads code %s of an error in a 200 like that status', async (code, kind, retryable) => {
    const error = await failure({
      status: 200,
      body: { id: 'gen', error: { code, message: PROMPT } },
    });

    expect(classifyModelFailure(error)).toBe(kind);
    expect(classifyAiFailure(error).retryable).toBe(retryable);
    expect(gate.succeeded).not.toHaveBeenCalled();
    expect(loggedText()).not.toContain(PROMPT);
  });

  it.each([
    ['with an error of its own', { error: { code: 502, message: PROMPT } }],
    ['without one', {}],
  ])('refuses an answer the provider broke off, %s, and keeps its tokens', async (_name, more) => {
    const message = { role: 'assistant', content: '{"summary":"s","points":[]}' };
    const choices = [{ index: 0, message, finish_reason: 'error', ...more }];

    const error = await failure({ status: 200, body: { choices, usage } });

    expect(classifyModelFailure(error)).toBe('unavailable');
    expect(spentTokens(error)).toEqual({ model: 'm', tokensIn: 40, tokensOut: 2 });
  });

  it('takes a 429 in a 200 for the upstream’s: our key was let through', async () => {
    const error = await failure(failsIn200(429), { fallback: true });
    expect(error).toBeInstanceOf(AiModelUnavailableError);
    expect(gate.throttled).not.toHaveBeenCalled();

    expect(await failure(failsIn200(429))).toBeInstanceOf(ProviderGateBusyError);
    const paid = await failure({ status: 200, body: { error: { code: 429 }, usage } });
    expect(rootOf(paid)).toBeInstanceOf(ProviderGateBusyError);
    expect(spentTokens(paid)).toEqual({ model: 'm', tokensIn: 40, tokensOut: 2 });
  });

  const good = '{"summary":"s","points":[]}';

  it.each(['', false, null, 0])('ignores an `error` that says nothing: %j', async (error) => {
    const message = { role: 'assistant', content: good };
    fake.script('m', {
      status: 200,
      body: { error, choices: [{ message, finish_reason: 'stop', error }], usage },
    });

    expect((await ask(provider())).data).toEqual({ summary: 's', points: [] });
  });

  it('takes a plain text in `error` for a failure', async () => {
    const error = await failure({ status: 200, body: { error: PROMPT } });

    expect(classifyModelFailure(error)).toBe('unavailable');
  });

  it.each([
    ['an empty choice', [{}]],
    ['no choice at all', [null]],
    ['choices that are no list', { 0: {} }],
    ['content of another type', [{ message: { content: 42 } }]],
    ['parts without text', [{ message: { content: [{ type: 'image_url' }, null] } }]],
  ])('refuses %s as an empty answer, with its tokens', async (_name, choices) => {
    const error = await failure({ status: 200, body: { choices, usage } });

    expect(error).toMatchObject({ problem: 'empty', tokensIn: 40, tokensOut: 2 });
    expect(classifyModelFailure(error)).toBe('bad_answer');
  });

  it('joins an answer that comes as text parts', async () => {
    const content = [good.slice(0, 9), good.slice(9)].map((text) => ({ type: 'text', text }));
    fake.script('m', { status: 200, body: { choices: [{ message: { content } }], usage } });

    expect((await ask(provider())).data).toEqual({ summary: 's', points: [] });
  });

  it('takes a 200 without a body for an empty answer', async () => {
    expect(await failure({ status: 200, body: undefined })).toMatchObject({ problem: 'empty' });
  });
});

describe('AiProvider and the provider gate', () => {
  const provider = () =>
    providerFor({ OPENAI_BASE_URL: openaiUrl, AI_CHAT_MODEL: 'gpt-unit-mini' });

  it('takes a slot with the priority of the job before it sends', async () => {
    await ask(provider(), { priority: 10 });

    expect(gate.acquire).toHaveBeenCalledWith('chat:shared', 10, { cost: 1 });
    expect(gate.succeeded).toHaveBeenCalledWith('chat:shared');
  });

  it('gives the place back once when the last check stops the call', async () => {
    const stopped = new Error('switched off');

    const call = ask(provider(), { priority: 10, beforeSend: () => Promise.reject(stopped) });

    await expect(call).rejects.toBe(stopped);
    expect(openai.requests).toHaveLength(0);
    expect(gate.settle).toHaveBeenCalledExactlyOnceWith('chat:shared', 10, -1, DAY);
  });

  it.each([200, 400, 503])('keeps the place of a call that was sent and got %i', async (status) => {
    if (status !== 200) openai.reply = () => ({ status, json: { error: { message: 'down' } } });

    await ask(provider(), { beforeSend: () => Promise.resolve() }).catch(() => undefined);

    expect(openai.requests).toHaveLength(1);
    expect(gate.settle).not.toHaveBeenCalled();
  });

  it('gives the place back when the time or the run ended before the send, at no cost', async () => {
    const late = await ask(provider(), {
      timeoutMs: 5,
      beforeSend: () => new Promise((resolve) => setTimeout(resolve, 20)),
    }).catch((caught: unknown) => caught);
    expect(late).toBeInstanceOf(AiUnsentTimeoutError);

    const controller = new AbortController();
    const cancelled = await ask(provider(), {
      signal: controller.signal,
      beforeSend: () => {
        controller.abort();
        return Promise.resolve();
      },
    }).catch((caught: unknown) => caught);

    expect(openai.requests).toHaveLength(0);
    expect(gate.settle).toHaveBeenCalledTimes(2);
    for (const error of [late, cancelled])
      expect(spentTokens(error)).not.toHaveProperty('unmetered');
  });

  it('sends nothing when the gate refuses', async () => {
    gate.acquire.mockResolvedValue({ allowed: false, reason: 'minute', retryInMs: 5000 });

    const error = await ask(provider()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ProviderGateBusyError);
    expect(error).toMatchObject({ reason: 'minute', retryInMs: 5000 });
    expect(openai.requests).toHaveLength(0);
  });
});

describe('AiProvider logs', () => {
  it('logs the token counts and never the prompt or the answer', async () => {
    const provider = providerFor({ OPENAI_BASE_URL: openaiUrl, AI_CHAT_MODEL: 'gpt-unit-mini' });

    await ask(provider);

    const logged = loggedText();
    expect(logged).toContain('tokensIn=120');
    expect(logged).toContain('tokensOut=30');
    expect(logged).not.toContain(PROMPT);
    expect(logged).not.toContain(ANSWER);
  });

  it('keeps the prompt and the answer out of the logs when the answer is rejected', async () => {
    openai.reply = openai.ok({ summary: 42, extra: ANSWER });
    const provider = providerFor({ OPENAI_BASE_URL: openaiUrl, AI_CHAT_MODEL: 'gpt-unit-mini' });

    await ask(provider).catch(() => undefined);

    const logged = loggedText();
    expect(logged).toContain('problem=schema');
    expect(logged).toContain('tokensIn=120');
    expect(logged).not.toContain(PROMPT);
    expect(logged).not.toContain(ANSWER);
  });
});

describe('AiProvider without a provider', () => {
  it('is off when the worker has no OPENAI_* variables', async () => {
    const withoutAi: Record<string, string> = { ...BASE_ENV };
    delete withoutAi.OPENAI_API_KEY;
    const provider = new AiProvider(
      aiProviderConfigFromEnv(validateWorkerEnv(withoutAi)),
      gateStub,
    );

    expect(provider.configured).toBe(false);
    await expect(ask(provider)).rejects.toBeInstanceOf(AiNotConfiguredError);
    // No slot is taken for a call that cannot be made.
    expect(gate.acquire).not.toHaveBeenCalled();
  });
});

describe('AiProvider and the ceilings of one call (UL-386)', () => {
  const provider = () => providerFor({ OPENAI_BASE_URL: openaiUrl, AI_CHAT_MODEL: 'm' });

  it('lowers a larger output cap to the ceiling', async () => {
    await ask(provider(), { maxOutputTokens: AI_OUTPUT_MAX_TOKENS + 1 });

    expect(openai.requests[0]?.body).toMatchObject({ max_tokens: AI_OUTPUT_MAX_TOKENS });
  });

  it('sends a prompt of the ceiling, and gives the slot of a longer one back', async () => {
    const [half, rest] = ['x'.repeat(100), 'x'.repeat(AI_CONTEXT_MAX_CHARS - 100)];
    const messages = [
      { role: 'system' as const, content: half },
      { role: 'user' as const, content: rest },
    ];
    await ask(provider(), { messages });
    expect(openai.requests).toHaveLength(1);

    const error = await ask(provider(), {
      messages: () => [...messages, { role: 'user', content: 'x' }],
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AiPromptTooLongError);
    expect(openai.requests).toHaveLength(1);
    expect(gate.settle).toHaveBeenCalledTimes(1);
  });
});

// UL-387: the embedding client against a fake OpenAI-compatible server. The gate is a stub here; its
// windows run in test/integration/ai-embed-gate.int-spec.ts.
import { Logger } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AI_CHUNK_DIM,
  EMBED_DAY_TOKENS_PER_BATCH_TEXT,
  validateWorkerEnv,
} from '../../core/config/worker-env.js';
import { FakeEmbeddings, fakeEmbedding } from '../../../test/fixtures/fake-embeddings.js';
import {
  AI_EMBED_MAX_INPUT_CHARS,
  AiEmbedder,
  aiEmbedderConfigFromEnv,
  estimateEmbedTokens,
  storedModelName,
} from './ai-embedder.js';
import {
  AiEmbedFailedError,
  AiEmbedNotConfiguredError,
  AiEmbedResponseInvalidError,
} from './ai-errors.js';
import { AI_PRIORITY } from './ai-priority.js';
import {
  AI_EMBED_GATE_KEY,
  gateLimits,
  type ProviderGate,
  ProviderGateBusyError,
} from './provider-gate.js';

const API_KEY = 'unit-embed-key-ul387';
const BASE_ENV = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  S3_ENDPOINT: 'http://127.0.0.1:58333',
  S3_PUBLIC_ENDPOINT: 'https://files.example.test',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'app-dev',
  S3_ACCESS_KEY_ID: 'test-access-key',
  S3_SECRET_ACCESS_KEY: 'test-secret-key',
};
// Unique and long, so a leak cannot hide behind a common word.
const SECRET = 'unit-message-text-ul387-5b2d';
const INPUTS = [`${SECRET} one`, `${SECRET} number two`, `${SECRET} three`];
const ESTIMATE = Math.ceil(INPUTS.join('').length / 2);
const DAY = 20_000;

const fake = new FakeEmbeddings();
const gate = {
  acquire: vi.fn<ProviderGate['acquire']>(),
  throttled: vi.fn<ProviderGate['throttled']>(),
  succeeded: vi.fn<ProviderGate['succeeded']>(),
  settle: vi.fn<ProviderGate['settle']>(),
};

const configFor = (env: Record<string, string> = {}) =>
  aiEmbedderConfigFromEnv(
    validateWorkerEnv({
      ...BASE_ENV,
      EMBED_BASE_URL: fake.baseUrl,
      EMBED_API_KEY: API_KEY,
      AI_EMBED_MODEL: 'bge-m3',
      EMBED_DIM: '1024',
      ...env,
    }),
  );
/** The embedder as the worker builds it: from the validated environment. */
const embedder = (config = configFor()) => new AiEmbedder(config, gate as unknown as ProviderGate);
const embed = (inputs = INPUTS) => embedder().embed({ inputs, priority: AI_PRIORITY.BULK });
const errorOf = (inputs = INPUTS) => embed(inputs).catch((error: unknown) => error);

/** Every argument of every Nest Logger call, as one string. */
const loggedText = () =>
  (['log', 'warn', 'error', 'debug', 'verbose'] as const)
    .flatMap((method) => vi.mocked(Logger.prototype[method]).mock.calls)
    .map((call) => JSON.stringify(call))
    .join('\n');

beforeAll(() => fake.start());
afterAll(() => fake.stop());

beforeEach(() => {
  fake.reset();
  gate.acquire.mockReset().mockResolvedValue({ allowed: true, day: DAY });
  gate.throttled.mockReset().mockImplementation((_key, ms) => Promise.resolve(ms ?? 1000));
  gate.succeeded.mockReset().mockResolvedValue(undefined);
  gate.settle.mockReset().mockResolvedValue(undefined);
  for (const method of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    vi.spyOn(Logger.prototype, method).mockImplementation(() => undefined);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AiEmbedder.embed', () => {
  it('sends one request with the model, the texts in order and plain numbers asked for', async () => {
    const result = await embed();

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toEqual({
      path: '/v1/embeddings',
      authorization: `Bearer ${API_KEY}`,
      body: { model: 'bge-m3', input: INPUTS, encoding_format: 'float' },
    });
    // Under the name the rows get: the search compares by it.
    expect(result.model).toBe(storedModelName({ model: 'bge-m3', baseURL: fake.baseUrl }));
    expect(result.vectors).toEqual(INPUTS.map((text) => fakeEmbedding(text)));
    expect(result.vectors[0]).toHaveLength(AI_CHUNK_DIM);
  });

  it('puts the vectors in the order of the inputs, whatever order the server lists them in', async () => {
    fake.answer = { shuffled: true };

    expect((await embed()).vectors).toEqual(INPUTS.map((text) => fakeEmbedding(text)));
  });

  it('reserves an estimate with the limits of its own key and corrects it by the usage', async () => {
    fake.answer = { promptTokens: 7 };

    const result = await embed();

    expect(gate.acquire).toHaveBeenCalledExactlyOnceWith(AI_EMBED_GATE_KEY, AI_PRIORITY.BULK, {
      limits: { rpm: 300, rpd: 9_000_000, backgroundShare: 0.8 },
      cost: ESTIMATE,
    });
    expect(result.tokens).toBe(7);
    expect(gate.settle).toHaveBeenCalledExactlyOnceWith(
      AI_EMBED_GATE_KEY,
      AI_PRIORITY.BULK,
      7 - ESTIMATE,
      DAY,
    );
    expect(gate.succeeded).toHaveBeenCalledExactlyOnceWith(AI_EMBED_GATE_KEY);
  });

  it.each([null, 0, 9_000_000])('keeps the estimate when the usage is %s', async (promptTokens) => {
    fake.answer = { promptTokens };

    expect((await embed()).tokens).toBe(ESTIMATE);
    expect(gate.settle).toHaveBeenCalledWith(AI_EMBED_GATE_KEY, AI_PRIORITY.BULK, 0, DAY);
  });

  it('takes a usage up to its cap and warns, in numbers only, about one above it', async () => {
    const cap = ESTIMATE * 10 + 100;
    fake.answer = { promptTokens: cap };
    expect((await embed()).tokens).toBe(cap);
    fake.answer = { promptTokens: null };
    await embed();
    expect(vi.mocked(Logger.prototype.warn)).not.toHaveBeenCalled();

    fake.answer = { promptTokens: cap + 1 };
    expect((await embed()).tokens).toBe(ESTIMATE);

    const reported = `${String(cap + 1)},${String(cap + 1)}`;
    expect(vi.mocked(Logger.prototype.warn).mock.calls).toEqual([
      [
        `embed usage discarded model=bge-m3 inputs=3 reported=${reported} estimate=${String(ESTIMATE)}`,
      ],
    ]);
  });

  it.each([
    ['count', { missing: 1 }],
    ['index', { sameIndex: true }],
    ['dimension', { dimension: AI_CHUNK_DIM - 1 }],
    ['not_a_number', { notANumber: true }],
    ['not_a_number', { tooLarge: true }],
    ['no_direction', { allValues: 0 }],
    // Not zero, but the squares are in float4.
    ['no_direction', { allValues: 1e-30 }],
    ['no_direction', { allValues: 1e30 }],
  ] as const)(
    'rejects an answer with a wrong %s, its tokens still counted',
    async (problem, bad) => {
      fake.answer = { ...bad, promptTokens: 9 };

      const error = await errorOf();

      expect(error).toBeInstanceOf(AiEmbedResponseInvalidError);
      expect(error).toMatchObject({ problem, model: 'bge-m3', tokens: 9 });
      expect(gate.settle).toHaveBeenCalledOnce();
    },
  );

  it('names the inputs whose own vector is bad, and none when the whole answer is', async () => {
    fake.answer = { zeroFor: 'number two' };
    expect(await errorOf()).toMatchObject({ problem: 'no_direction', inputs: [1] });
    fake.answer = { zeroFor: SECRET };
    expect(await errorOf()).toMatchObject({ problem: 'no_direction', inputs: [0, 1, 2] });
    fake.answer = { dimension: AI_CHUNK_DIM - 1 };
    expect(await errorOf()).toMatchObject({ problem: 'dimension', inputs: [] });
  });

  it('sends nothing when the gate is closed', async () => {
    gate.acquire.mockResolvedValue({ allowed: false, reason: 'day', retryInMs: 5000 });

    const error = await errorOf();

    expect(error).toBeInstanceOf(ProviderGateBusyError);
    expect(error).toMatchObject({ key: 'embed:shared', reason: 'day', retryInMs: 5000 });
    expect(fake.requests).toHaveLength(0);
  });

  it('pauses its key for the Retry-After of a 429 and does not retry by itself', async () => {
    fake.failures = [{ status: 429, retryAfter: 3 }];

    const error = await errorOf();

    expect(error).toBeInstanceOf(ProviderGateBusyError);
    expect(error).toMatchObject({ key: 'embed:shared', reason: 'cooldown', retryInMs: 3000 });
    expect(gate.throttled).toHaveBeenCalledExactlyOnceWith(AI_EMBED_GATE_KEY, 3000);
    expect(gate.settle).not.toHaveBeenCalled();
    expect(fake.requests).toHaveLength(1);
  });

  it.each([
    [{ status: 400 }, 'BadRequestError'],
    [{ status: 401 }, 'AuthenticationError'],
    [{ status: 429, code: 'insufficient_quota' }, 'RateLimitError'],
    [{ status: 500 }, 'InternalServerError'],
  ])('fails with the status and the class only for %o', async (failure, kind) => {
    fake.failures = [failure];

    const error = await errorOf();

    expect(error).toBeInstanceOf(AiEmbedFailedError);
    expect(error).toMatchObject({ status: failure.status, kind });
    expect((error as Error).cause).toBeUndefined();
    // The fake server repeats the texts in its error.
    expect(`${(error as Error).stack ?? ''} ${JSON.stringify(error)}`).not.toContain(SECRET);
    expect(gate.settle).not.toHaveBeenCalled();
    expect(fake.requests).toHaveLength(1);
  });

  it('fails without a status when the caller cancels', async () => {
    const abort = new AbortController();
    fake.whileOpen = () => {
      abort.abort();
    };

    await expect(
      embedder().embed({ inputs: INPUTS, priority: AI_PRIORITY.INTERACTIVE, signal: abort.signal }),
    ).rejects.toMatchObject({ kind: 'APIUserAbortError', status: undefined });
  });

  it('gives up on an answer whose body never ends', async () => {
    fake.answer = { stalled: true };
    const slow = embedder({ ...configFor()!, timeoutMs: 100 });

    await expect(
      slow.embed({ inputs: INPUTS, priority: AI_PRIORITY.INTERACTIVE }),
    ).rejects.toMatchObject({
      name: 'AiEmbedFailedError',
      kind: 'APIConnectionTimeoutError',
      status: undefined,
    });
    expect(gate.settle).not.toHaveBeenCalled();
  });

  it('names a cancel by the caller also while the body is read', async () => {
    fake.answer = { stalled: true };
    const abort = new AbortController();
    const body = vi.spyOn(Response.prototype, 'text');
    const pending = embedder()
      .embed({ inputs: INPUTS, priority: AI_PRIORITY.INTERACTIVE, signal: abort.signal })
      .catch((error: unknown) => error);
    await vi.waitFor(() => {
      expect(body).toHaveBeenCalledOnce();
    });
    abort.abort();

    expect(await pending).toMatchObject({ kind: 'APIUserAbortError', status: undefined });
  });

  it('logs the model and the counts, never a text or the key', async () => {
    await embed();
    fake.failures = [{ status: 400 }];
    await errorOf();
    fake.answer = { missing: 1 };
    await errorOf();

    const text = loggedText();
    expect(text).toMatch(/embed ok model=bge-m3 inputs=3 tokens=\d+ durationMs=\d+/);
    expect(text).toContain('embed failed model=bge-m3 inputs=3 status=400');
    expect(text).toContain('embed rejected problem=count');
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(API_KEY);
  });

  it.each([
    ['no input', []],
    ['more inputs than a batch', Array.from({ length: 11 }, () => SECRET)],
    ['a text that is too long', [SECRET.padEnd(AI_EMBED_MAX_INPUT_CHARS + 1, '.')]],
  ])('refuses %s before it takes a slot', async (_name, inputs) => {
    const error = await errorOf(inputs);

    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).not.toContain(SECRET);
    expect(gate.acquire).not.toHaveBeenCalled();
    expect(fake.requests).toHaveLength(0);
  });
});

describe('storedModelName', () => {
  const name = (baseURL: string, model = 'bge-m3') => storedModelName({ model, baseURL });
  const base = name('https://one.example.test/v1');

  it('tells models and endpoints apart, and shows no address', () => {
    expect(base).toMatch(/^bge-m3@[0-9a-f]{12}$/);
    expect(name('https://two.example.test/v1')).not.toBe(base);
    expect(name('https://one.example.test/v2')).not.toBe(base);
    expect(name('https://one.example.test/v1', 'other')).not.toBe(base);
  });

  it.each([
    'https://one.example.test/v1/',
    'https://ONE.example.test:443/v1',
    'https://user:password@one.example.test/v1',
  ])('is the same for %s', (url) => {
    expect(name(url)).toBe(base);
  });
});

describe('AiEmbedder without EMBED_* variables', () => {
  it('is off and sends nothing', async () => {
    const off = embedder(aiEmbedderConfigFromEnv(validateWorkerEnv(BASE_ENV)));

    expect(off.configured).toBe(false);
    expect(off.model).toBeNull();
    await expect(off.embed({ inputs: INPUTS, priority: AI_PRIORITY.BULK })).rejects.toBeInstanceOf(
      AiEmbedNotConfiguredError,
    );
    expect(gate.acquire).not.toHaveBeenCalled();
    expect(fake.requests).toHaveLength(0);
  });
});

describe('the smallest day limit', () => {
  it('lets background work send a full batch of the longest texts', () => {
    for (const batchSize of [1, 40, 100]) {
      const tpd = Math.max(100_000, batchSize * EMBED_DAY_TOKENS_PER_BATCH_TEXT);
      const config = configFor({
        AI_EMBED_BATCH_SIZE: String(batchSize),
        AI_SHARED_EMBED_TPD: String(tpd),
      });
      const batch = Array.from({ length: batchSize }, () => 'x'.repeat(AI_EMBED_MAX_INPUT_CHARS));

      expect(estimateEmbedTokens(batch)).toBeLessThanOrEqual(
        gateLimits(config!.limits, AI_PRIORITY.BULK).backgroundRpd,
      );
    }
  });

  it('asks `beforeSend` once a slot is taken; a throw sends nothing and gives the tokens back', async () => {
    const stop = new Error('stop');
    const beforeSend = vi.fn(() => {
      expect(gate.acquire).toHaveBeenCalledOnce();
      return Promise.reject(stop);
    });

    await expect(
      embedder().embed({ inputs: INPUTS, priority: AI_PRIORITY.BULK, beforeSend }),
    ).rejects.toBe(stop);

    expect(fake.requests).toHaveLength(0);
    expect(gate.settle).toHaveBeenCalledExactlyOnceWith(
      AI_EMBED_GATE_KEY,
      AI_PRIORITY.BULK,
      -ESTIMATE,
      DAY,
    );
  });

  it('hands over the usable vectors of an answer that is unusable for one text', async () => {
    fake.answer = { zeroFor: INPUTS[1]! };

    const error = (await errorOf()) as AiEmbedResponseInvalidError;

    expect(error.inputs).toEqual([1]);
    expect(error.usable).toEqual(
      new Map([0, 2].map((index) => [index, fakeEmbedding(INPUTS[index]!)])),
    );
  });
});

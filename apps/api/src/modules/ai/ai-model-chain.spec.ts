// UL-548: the order of the tries and what ends them, with a scripted provider and breaker. The
// same rules on a real Redis, Postgres and HTTP: test/integration/ai-model-chain.int-spec.ts.
import type { OwnProvider } from './ai-own-provider.js';
import { ownProvidersStub } from './ai-own-provider.testing.js';
import { Logger } from '@nestjs/common';
import { APIConnectionTimeoutError, APIError } from 'openai';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  type MockInstance,
  vi,
} from 'vitest';
import { z } from 'zod';
import {
  AiAccessLostError,
  AiAnswerLostError,
  AiResponseInvalidError,
  AiRunLostError,
} from './ai-errors.js';
import {
  AiModelRefusedError,
  AiModelUnavailableError,
  AiTokensSpentError,
  classifyAiFailure,
  isUnmetered,
  rootOf,
  spentTokens,
} from './ai-failure.js';
import type { AiModelBreaker, BreakerPass } from './ai-model-breaker.js';
import {
  AI_CHAIN_MAX_MODELS,
  AI_CHAIN_MAX_WAIT_MS,
  AI_CHAIN_MIN_TIME_MS,
  AI_CHAIN_RESERVE_MS,
  AiModelChain,
  type AiChainRequest,
} from './ai-model-chain.js';
import {
  AI_GENERATION_TIMEOUT_MS,
  AI_PRIORITY,
  type AiPriority,
  AI_QUEUE_MAX_WAIT_MS,
} from './ai-priority.js';
import type { AiProvider } from './ai-provider.js';
import { AI_CHAT_GATE_KEY, ProviderGateBusyError } from './provider-gate.js';

const PROMPT = 'unit-prompt-text-ul548-51ab';

const down = (status = 503) => APIError.generate(status, { error: {} }, PROMPT, new Headers());
const invalid = (model: string, problem: 'not_json' | 'truncated' = 'not_json') =>
  new AiResponseInvalidError(problem, model, 10, 5);

type Step = Error | 'ok';

/** `script` answers the calls in order; `passes` are the breakers' states, closed by default. */
function setup(models: string[], script: Step[], passes: Record<string, BreakerPass> = {}) {
  const chat = vi.fn<AiProvider['chat']>();
  for (const step of script) {
    chat.mockImplementationOnce(async (request) => {
      await request.beforeSend?.();
      if (step !== 'ok') throw step;
      return { data: 'answer', model: request.model ?? 'env', tokensIn: 7, tokensOut: 3 };
    });
  }
  const breaker = {
    enter: vi.fn<AiModelBreaker['enter']>(({ modelId }) =>
      Promise.resolve(passes[modelId] ?? { state: 'closed' }),
    ),
    failed: vi.fn<AiModelBreaker['failed']>().mockResolvedValue('closed'),
    succeeded: vi.fn<AiModelBreaker['succeeded']>().mockResolvedValue('closed'),
    release: vi.fn<AiModelBreaker['release']>().mockResolvedValue(undefined),
    nextFreeIn: vi.fn<AiModelBreaker['nextFreeIn']>().mockResolvedValue(45_000),
  };
  const list = vi
    .fn()
    .mockResolvedValue(models.map((modelId) => ({ provider: 'openrouter', modelId })));
  const shared = { gateKey: AI_CHAT_GATE_KEY, chat } as unknown as AiProvider;
  const beforeSend = vi.fn().mockResolvedValue(undefined);
  const controller = new AbortController();
  /** `waitedMs`: how long ago the user asked; `usedMs`: what the handler took of the run. */
  const ask = (
    own?: OwnProvider,
    waitedMs = 0,
    priority: AiPriority = AI_PRIORITY.USER_ACTION,
    usedMs = 0,
  ) =>
    new AiModelChain(
      shared,
      { list } as never,
      breaker as unknown as AiModelBreaker,
      ownProvidersStub(own),
    ).chat({
      workspaceId: 'ws-1',
      messages: [{ role: 'user', content: PROMPT }],
      schema: z.string(),
      schemaName: 'answer',
      priority,
      askedAt: new Date(Date.now() - waitedMs),
      deadlineAt: performance.now() + AI_GENERATION_TIMEOUT_MS - usedMs,
      countIn: () => Promise.resolve(),
      beforeSend,
      signal: controller.signal,
    });
  const asked = () => chat.mock.calls.map(([request]) => request.model);
  return { ask, asked, chat, breaker, beforeSend, controller, list };
}

let log: MockInstance<Logger['log']>;

beforeEach(() => {
  log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AiModelChain: the next model', () => {
  it('stops at the first answer', async () => {
    const { ask, asked, breaker } = setup(['one', 'two'], ['ok']);

    expect(await ask()).toEqual({ data: 'answer', model: 'one', tokensIn: 7, tokensOut: 3 });
    expect(asked()).toEqual(['one']);
    expect(breaker.succeeded).toHaveBeenCalledTimes(1);
    // The breaker of a model that is not called is not asked: it could hand out its only probe.
    expect(breaker.enter).toHaveBeenCalledTimes(1);
  });

  it('is asked after an upstream 429, which opens the breaker for its Retry-After', async () => {
    const { ask, asked, breaker, beforeSend, chat } = setup(
      ['one', 'two'],
      [new AiModelUnavailableError('one', 9000), 'ok'],
    );

    expect((await ask()).model).toBe('two');
    expect(asked()).toEqual(['one', 'two']);
    expect(chat.mock.calls[0]![0].fallback).toBe(true);
    expect(breaker.failed).toHaveBeenCalledWith(
      { provider: 'openrouter', modelId: 'one' },
      { state: 'closed' },
      { upstream: true, gone: false, retryAfterMs: 9000 },
    );
    // The access is checked again before each call.
    expect(beforeSend).toHaveBeenCalledTimes(2);
  });

  it('is asked after a 5xx, which counts as a failure', async () => {
    const { ask, breaker } = setup(['one', 'two'], [down(), 'ok']);

    expect((await ask()).model).toBe('two');
    expect(breaker.failed).toHaveBeenCalledTimes(1);
    expect(breaker.failed.mock.calls[0]![2]).toMatchObject({ upstream: false });
  });

  it('is asked at most twice more, and the last error ends the call', async () => {
    const last = down(502);
    const { ask, asked } = setup(['one', 'two', 'three', 'four'], [down(), down(), last, 'ok']);

    await expect(ask()).rejects.toBe(last);
    expect(asked()).toHaveLength(AI_CHAIN_MAX_MODELS);
  });
});

describe('AiModelChain: a bad answer', () => {
  it('gets one more try, the breaker is left alone and both answers’ tokens count', async () => {
    const { ask, breaker } = setup(['one', 'two'], [invalid('one'), 'ok']);

    expect(await ask()).toMatchObject({ model: 'two', tokensIn: 17, tokensOut: 8 });
    expect(breaker.failed).not.toHaveBeenCalled();
  });

  it('twice ends the call with the tokens of both', async () => {
    const { ask, asked } = setup(['one', 'two', 'three'], [invalid('one'), invalid('two'), 'ok']);

    const error = await ask().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AiResponseInvalidError);
    expect(error).toMatchObject({ model: 'two', tokensIn: 20, tokensOut: 10 });
    expect(asked()).toEqual(['one', 'two']);
  });

  it('keeps its tokens when the next model is down', async () => {
    const cause = down();
    const { ask, asked } = setup(['one', 'two', 'three'], [invalid('one'), cause, 'ok']);

    const error = await ask().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AiTokensSpentError);
    expect(error).toMatchObject({ model: 'one', tokensIn: 10, tokensOut: 5, cause });
    // The job must not run again: it would start at model one and pay for the same answer.
    expect(classifyAiFailure(error)).toEqual({ code: 'ai.generation_failed', retryable: false });
    expect((error as Error).message).not.toContain(PROMPT);
    expect(asked()).toEqual(['one', 'two']);
  });

  it('ends the call when no slot is left for another model, instead of starting again', async () => {
    const busy = new ProviderGateBusyError({ reason: 'minute', retryInMs: 1 });
    const { ask, asked, breaker } = setup(['one', 'two'], [invalid('one'), busy]);

    const error = await ask().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AiResponseInvalidError);
    expect(error).toMatchObject({ model: 'one', tokensIn: 10, tokensOut: 5 });
    expect(asked()).toEqual(['one', 'two']);
    expect(breaker.nextFreeIn).not.toHaveBeenCalled();
  });

  it('keeps its tokens when the run is cancelled while the next slot is refused', async () => {
    const cause = new ProviderGateBusyError({ reason: 'minute', retryInMs: 1 });
    const { ask, controller, chat } = setup(['one', 'two'], [invalid('one')]);
    chat.mockImplementationOnce(() => {
      controller.abort();
      return Promise.reject(cause);
    });

    await expect(ask()).rejects.toMatchObject({ model: 'one', tokensIn: 10, tokensOut: 5, cause });
  });
});

describe('AiModelChain: an answer without usage (UL-386)', () => {
  const told = (error: unknown) => isUnmetered(spentTokens(error));
  const free = (model: string) => new AiResponseInvalidError('not_json', model, 0, 0);
  const brokenOff = new AiTokensSpentError('one', 0, 0, { cause: down() });

  it.each([
    ['a bad one', free('one')],
    ['one that broke off', brokenOff],
  ])('is told next to the good answer: %s', async (_name, first) => {
    const { ask } = setup(['one', 'two'], [first, 'ok']);
    expect(await ask()).toMatchObject({ model: 'two', tokensIn: 7, unmetered: true });
  });

  it.each([
    ['a refusal', free('one'), down()],
    ['a refusal, after one that broke off', brokenOff, down()],
    ['a bad answer with usage', free('one'), invalid('two')],
    ['a lost row', free('one'), new AiRunLostError()],
    ['no slot', free('one'), new ProviderGateBusyError({ reason: 'minute', retryInMs: 1 })],
  ])('is told with the failure of the next model: %s', async (_name, first, second) => {
    const { ask } = setup(['one', 'two'], [first, second]);
    const error = await ask().catch((caught: unknown) => caught);
    expect(told(error)).toBe(true);
  });

  it('keeps what the failure says: a bad answer is never paid for again', async () => {
    const { ask } = setup(['one', 'two'], [free('one'), invalid('two')]);
    const error = await ask().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ tokensIn: 10, tokensOut: 5 });
    expect(classifyAiFailure(error)).toEqual({ code: 'ai.generation_failed', retryable: false });
  });

  it('is told of a good answer after a bad one that said what it cost', async () => {
    const { ask, chat } = setup(['one', 'two'], [invalid('one')]);
    chat.mockResolvedValueOnce({ data: 'answer', model: 'two', tokensIn: 0, tokensOut: 0 });
    expect(await ask()).toMatchObject({ model: 'two', tokensIn: 10, unmetered: true });
  });

  it('is not claimed when every answer said what it cost', async () => {
    const { ask } = setup(['one', 'two'], [invalid('one'), 'ok']);
    expect(await ask()).not.toHaveProperty('unmetered');
    const failed = setup(['one', 'two'], [invalid('one'), down()]);
    expect(told(await failed.ask().catch((caught: unknown) => caught))).toBe(false);
  });
});

describe('AiModelChain: tokens already spent', () => {
  const paid = (cause: Error) => new AiTokensSpentError('two', 4, 2, { cause });
  const failure = (script: Step[], passes?: Record<string, BreakerPass>) =>
    setup(['one', 'two'], script, passes)
      .ask()
      .catch((caught: unknown) => caught);

  it('travel with a lost row, so that a cancelled request keeps them', async () => {
    const cause = new AiRunLostError();
    expect(await failure([invalid('one'), cause])).toMatchObject({ tokensIn: 10, cause });
  });

  it('of a model that is gone count, though its failure does not decide', async () => {
    const bad = await failure([invalid('one'), paid(down(404))]);
    expect(bad).toBeInstanceOf(AiResponseInvalidError);
    expect(bad).toMatchObject({ model: 'one', tokensIn: 14, tokensOut: 7 });
  });

  it('travel with the wait for overloaded models', async () => {
    const error = await failure([
      new AiModelUnavailableError('one'),
      paid(new AiModelUnavailableError('two')),
    ]);
    expect(error).toMatchObject({ model: 'two', tokensIn: 4, tokensOut: 2 });
    expect(rootOf(error)).toMatchObject({
      name: 'ProviderGateBusyError',
      key: null,
      retryInMs: 45_000,
    });
  });
});

describe('AiModelChain: a pause of our key after another failure', () => {
  const pause = new ProviderGateBusyError({ reason: 'cooldown', retryInMs: 7_000 });

  it.each([
    ['a model that is down', down()],
    ['an overloaded one', new AiModelUnavailableError('one')],
  ])('makes the job wait for the key after %s', async (_name, first) => {
    const { ask, breaker } = setup(['one', 'two'], [first, pause]);

    await expect(ask()).rejects.toBe(pause);
    expect(breaker.nextFreeIn).not.toHaveBeenCalled();
  });

  it('does not after a bad answer, which another run would pay for again', async () => {
    await expect(setup(['one', 'two'], [invalid('one'), pause]).ask()).rejects.toMatchObject({
      name: 'AiResponseInvalidError',
      tokensIn: 10,
    });
  });
});

describe('AiModelChain: a model that another job is trying', () => {
  const busy: BreakerPass = { state: 'busy' };

  it('is not asked, and the job waits when it is the only one left', async () => {
    const only = setup(['one'], ['ok'], { one: busy });
    await expect(only.ask()).rejects.toMatchObject({ reason: 'models', retryInMs: 10_000 });
    expect(only.asked()).toEqual([]);

    const gone = setup(['one', 'two'], ['ok'], { one: { state: 'gone' }, two: busy });
    await expect(gone.ask()).rejects.toBeInstanceOf(ProviderGateBusyError);
    expect(gone.asked()).toEqual([]);
  });

  it('does not keep the job from an open one', async () => {
    const { ask, asked } = setup(['one', 'two'], ['ok'], { one: busy, two: { state: 'open' } });
    await ask();
    expect(asked()).toEqual(['two']);
  });

  it('ends the request once it has waited long enough', async () => {
    const { ask, asked } = setup(['one'], ['ok'], { one: busy });
    const error = await ask(undefined, AI_CHAIN_MAX_WAIT_MS).catch((caught: unknown) => caught);
    expect(rootOf(error)).toBeInstanceOf(AiModelUnavailableError);
    expect(classifyAiFailure(error).retryable).toBe(false);
    expect(asked()).toEqual([]);
  });

  it('is not asked when that job came first after the last open time ended', async () => {
    const { ask, asked, breaker } = setup(['one'], ['ok']);
    breaker.enter.mockResolvedValueOnce({ state: 'open' }).mockResolvedValueOnce(busy);
    await expect(ask()).rejects.toMatchObject({ reason: 'models', retryInMs: 10_000 });
    expect(asked()).toEqual([]);
  });
});

describe('AiModelChain: a model an admin holds back (UL-951)', () => {
  const forced: BreakerPass = { state: 'forced' };

  it('is skipped for the next one, and for an open one behind it', async () => {
    for (const two of [{ state: 'closed' }, { state: 'open' }] as const) {
      const { ask, asked } = setup(['one', 'two'], ['ok'], { one: forced, two });
      await ask();
      expect(asked()).toEqual(['two']);
    }
  });

  it('is never tried all the same: the job waits until the first model may be', async () => {
    const gone: BreakerPass = { state: 'gone' };
    for (const [one, two] of [
      [forced, forced],
      [forced, gone],
      [gone, forced],
    ] as const) {
      const { ask, asked, breaker } = setup(['one', 'two'], ['ok'], { one, two });
      await expect(ask()).rejects.toMatchObject({ reason: 'models', retryInMs: 45_000 });
      expect(asked()).toEqual([]);
      expect(breaker.nextFreeIn).toHaveBeenCalledExactlyOnceWith([
        { provider: 'openrouter', modelId: 'one' },
        { provider: 'openrouter', modelId: 'two' },
      ]);
    }
  });

  it('is not asked when the admin came just before the last look', async () => {
    const { ask, asked, breaker } = setup(['one'], ['ok']);
    breaker.enter.mockResolvedValueOnce({ state: 'open' }).mockResolvedValueOnce(forced);
    await expect(ask()).rejects.toMatchObject({ reason: 'models' });
    expect(asked()).toEqual([]);
  });

  it('ends the request once it has waited long enough, or when Redis cannot say how long', async () => {
    const late = setup(['one'], [], { one: forced });
    const error = await late.ask(undefined, AI_CHAIN_MAX_WAIT_MS).catch((e: unknown) => e);
    expect(rootOf(error)).toBeInstanceOf(AiModelUnavailableError);
    expect(classifyAiFailure(error).retryable).toBe(false);

    const blind = setup(['one'], [], { one: forced });
    blind.breaker.nextFreeIn.mockResolvedValue(undefined);
    await expect(blind.ask()).rejects.toBeInstanceOf(AiModelUnavailableError);
  });
});

describe('AiModelChain: every model is overloaded upstream', () => {
  const overloaded = (model: string) => new AiModelUnavailableError(model);

  it('makes the job wait for the first breaker to end, one model or several', async () => {
    for (const models of [['one'], ['one', 'two']]) {
      const { ask, asked } = setup(models, models.map(overloaded));

      const error = await ask().catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ProviderGateBusyError);
      expect(error).toMatchObject({ key: null, reason: 'models', retryInMs: 45_000 });
      expect(asked()).toEqual(models);
    }
  });

  it('waits too when the gate has no slot for the next model', async () => {
    const busy = new ProviderGateBusyError({ reason: 'minute', retryInMs: 1 });
    const { ask, breaker } = setup(['one', 'two'], [overloaded('one'), busy]);
    breaker.nextFreeIn.mockResolvedValue(0);

    await expect(ask()).rejects.toMatchObject({ reason: 'models', retryInMs: 1_000 });
  });

  it.each([
    [AI_PRIORITY.USER_ACTION, AI_CHAIN_MAX_WAIT_MS],
    [AI_PRIORITY.INTERACTIVE, AI_QUEUE_MAX_WAIT_MS],
  ])('waits no longer than its bound (priority %i)', async (priority, bound) => {
    const last = overloaded('one');
    const near = setup(['one'], [last]);
    const error = await near.ask(undefined, bound - 10_000, priority).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderGateBusyError);
    expect((error as ProviderGateBusyError).retryInMs).toBeLessThanOrEqual(10_000);

    // Then it ends, with no second attempt.
    const late = await setup(['one'], [last])
      .ask(undefined, bound, priority)
      .catch((e: unknown) => e);
    expect(rootOf(late)).toBe(last);
    expect(classifyAiFailure(late).retryable).toBe(false);
  });

  it('fails as before without Redis, or when a model failed otherwise', async () => {
    const last = overloaded('two');
    const blind = setup(['one', 'two'], [overloaded('one'), last]);
    blind.breaker.nextFreeIn.mockResolvedValue(undefined);
    await expect(blind.ask()).rejects.toBe(last);

    await expect(setup(['one', 'two'], [down(), last]).ask()).rejects.toBe(last);
  });
});

describe('AiModelChain: a slow failure', () => {
  it.each([
    ['asks the next model while there is time for it', 0, 2],
    ['leaves the retry to the job when there is not', 1, 1],
  ])('%s', async (_name, late, calls) => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const error = down();
    const { ask, asked, beforeSend } = setup(['one', 'two'], [error, error]);
    beforeSend.mockImplementationOnce(() => {
      now = AI_GENERATION_TIMEOUT_MS - AI_CHAIN_MIN_TIME_MS + late;
      return Promise.resolve();
    });

    await expect(ask()).rejects.toBe(error);
    expect(asked()).toHaveLength(calls);
  });
});

describe('AiModelChain: the limit of each call', () => {
  it('leaves time to store the outcome before the run’s own limit', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const { ask, chat, beforeSend } = setup(['one', 'two'], [down(), 'ok']);
    beforeSend.mockImplementationOnce(() => {
      now = 30_000;
      return Promise.resolve();
    });

    await ask();

    expect(chat.mock.calls.map(([request]) => request.timeoutMs)).toEqual([180_000, 150_000]);
  });

  it('counts what the handler did before the call', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const { ask, chat } = setup(['one'], ['ok']);

    await ask(undefined, 0, undefined, 25_000);

    expect(chat.mock.calls[0]![0].timeoutMs).toBe(155_000);
  });

  it('asks nobody when the handler took all the time, and leaves the retry', async () => {
    const { ask, asked, breaker } = setup(['one'], ['ok']);
    const used = AI_GENERATION_TIMEOUT_MS - AI_CHAIN_RESERVE_MS;

    const error = await ask(undefined, 0, undefined, used).catch((caught: unknown) => caught);

    expect(classifyAiFailure(error)).toEqual({ code: 'ai.provider_timeout', retryable: true });
    // Nothing was sent, so nothing is held for it (UL-386).
    expect(spentTokens(error)).toEqual({ model: null, tokensIn: 0, tokensOut: 0 });
    expect(asked()).toEqual([]);
    expect(breaker.enter).not.toHaveBeenCalled();
  });

  it('covers the list of models too', async () => {
    const { ask, list, controller } = setup(['one'], ['ok']);
    list.mockReturnValue(new Promise(() => undefined));
    setTimeout(() => {
      controller.abort();
    }, 10);

    await expect(ask()).rejects.toThrow('AI run aborted');
  });
});

describe('AiModelChain: a call that broke off after tokens were spent', () => {
  const broken = (cause: Error) => new AiTokensSpentError('one', 4, 2, { cause });

  it('goes on with the next model and counts them', async () => {
    const { ask, breaker } = setup(['one', 'two'], [broken(down(502)), 'ok']);

    expect(await ask()).toMatchObject({ model: 'two', tokensIn: 11, tokensOut: 5 });
    expect(breaker.failed).toHaveBeenCalledTimes(1);
  });

  it('leaves the job its retry, with the tokens of every try', async () => {
    const { ask } = setup(['one', 'two'], [broken(down(502)), broken(down(502))]);

    const error = await ask().catch((caught: unknown) => caught);

    expect(error).toMatchObject({ tokensIn: 8, tokensOut: 4 });
    expect(classifyAiFailure(error).retryable).toBe(true);
  });
});

describe('AiModelChain: a model the provider no longer has', () => {
  const overloaded = new AiModelUnavailableError('two');

  it('costs nothing but the try: the next model answers, and its breaker opens', async () => {
    const { ask, breaker } = setup(['one', 'two'], [down(404), 'ok']);

    expect((await ask()).model).toBe('two');
    expect(breaker.failed.mock.calls[0]![2]).toMatchObject({ gone: true });
  });

  it('does not decide how the call ends while another model said more', async () => {
    const last = down(503);
    await expect(setup(['one', 'two'], [last, down(404)]).ask()).rejects.toBe(last);
    for (const script of [
      [down(404), overloaded],
      [overloaded, down(404)],
    ]) {
      const error = await setup(['one', 'two'], script)
        .ask()
        .catch((caught: unknown) => caught);
      expect(error).toMatchObject({ key: null, reason: 'models', retryInMs: 45_000 });
    }
  });

  it('lets the job wait for a slot for the next one', async () => {
    const busy = new ProviderGateBusyError({ reason: 'minute', retryInMs: 7 });
    await expect(setup(['one', 'two'], [down(404), busy]).ask()).rejects.toBe(busy);
  });

  it('ends the call when it is the only one', async () => {
    const error = down(404);
    await expect(setup(['one'], [error]).ask()).rejects.toBe(error);
  });

  it('is the last to be tried when every breaker is open', async () => {
    const { ask, asked } = setup(['one', 'two'], ['ok'], {
      one: { state: 'gone' },
      two: { state: 'open' },
    });
    await ask();
    expect(asked()).toEqual(['two']);

    const none = setup(['one'], ['ok'], { one: { state: 'gone' } });
    await none.ask();
    expect(none.asked()).toEqual(['one']);
  });
});

describe('AiModelChain: a model that refused the text (UL-869)', () => {
  const moderated = (model = 'one') => new AiModelRefusedError(model, 'moderated', 403);

  it('sends the request to the next one, and its breaker hears nothing', async () => {
    const probe: BreakerPass = { state: 'probe', token: 't' };
    const { ask, breaker } = setup(['one', 'two'], [moderated(), 'ok'], { one: probe });

    expect((await ask()).model).toBe('two');
    // Or one person's text could take the model away from everybody.
    expect(breaker.failed).not.toHaveBeenCalled();
    expect(breaker.release).toHaveBeenCalledWith(expect.anything(), probe);
  });

  it('ends the call at three, without a second attempt', async () => {
    const models = ['one', 'two', 'three', 'four'];
    const { ask, asked } = setup(models, models.map(moderated));

    const error = await ask().catch((caught: unknown) => caught);

    expect(asked()).toHaveLength(AI_CHAIN_MAX_MODELS);
    expect(classifyAiFailure(error)).toEqual({ code: 'ai.generation_failed', retryable: false });
  });

  it('leaves the retry to a model that was down, in either order', async () => {
    const last = down(503);
    for (const script of [
      [last, moderated()],
      [moderated(), last],
    ]) {
      await expect(setup(['one', 'two'], script).ask()).rejects.toBe(last);
    }
  });

  it('does not wait beside an overloaded one: it would only be asked again', async () => {
    const overloaded = new AiModelUnavailableError('one');
    const { ask, breaker } = setup(['one', 'two'], [overloaded, moderated('two')]);

    await expect(ask()).rejects.toBe(overloaded);
    expect(breaker.nextFreeIn).not.toHaveBeenCalled();
  });

  it('is not paid for again after a bad answer', async () => {
    const error = await setup(['one', 'two', 'three'], [invalid('one'), moderated('two')])
      .ask()
      .catch((caught: unknown) => caught);

    expect(classifyAiFailure(error).retryable).toBe(false);
    expect(spentTokens(error)).toMatchObject({ tokensIn: 10, tokensOut: 5 });
  });
});

describe('AiModelChain: an id the provider does not know (UL-869)', () => {
  it('goes to the next model, and its breaker opens as for a 404', async () => {
    const gone = new AiModelRefusedError('one', 'gone', 400);
    const { ask, breaker } = setup(['one', 'two'], [gone, 'ok']);

    expect((await ask()).model).toBe('two');
    expect(breaker.failed.mock.calls[0]![2]).toMatchObject({ gone: true, upstream: false });
  });
});

describe('AiModelChain: an answer lost on the way (UL-869)', () => {
  it('goes to the next model, and the cost of both together stays unknown', async () => {
    const answer = await setup(['one', 'two'], [new AiAnswerLostError(), 'ok']).ask();

    expect(answer).toMatchObject({ model: 'two', tokensIn: 7, unmetered: true });
  });

  it('leaves the job its one retry', async () => {
    const error = await setup(['one'], [new AiAnswerLostError()])
      .ask()
      .catch((caught: unknown) => caught);

    expect(classifyAiFailure(error).retryable).toBe(true);
    expect(isUnmetered(spentTokens(error))).toBe(true);
  });
});

describe('AiModelChain: what another model would not cure', () => {
  it.each([
    ['our key’s limit', new ProviderGateBusyError({ reason: 'cooldown', retryInMs: 1 })],
    ['a wrong key', down(401)],
    ['no credits', down(402)],
    ['a bad request', down(400)],
    ['a 403 of our key', down(403)],
    ['a cut-off answer', invalid('one', 'truncated')],
    ['lost access', new AiAccessLostError()],
    ['a lost run', new AiRunLostError()],
  ])('%s ends the call and gives a probe back', async (_name, error) => {
    const probe: BreakerPass = { state: 'probe', token: 't' };
    const { ask, asked, breaker } = setup(['one', 'two'], [error, 'ok'], { one: probe });

    await expect(ask()).rejects.toBe(error);
    expect(asked()).toEqual(['one']);
    expect(breaker.failed).not.toHaveBeenCalled();
    expect(breaker.release).toHaveBeenCalledWith(expect.anything(), probe);
  });

  it('a timeout counts as a failure, but leaves no time for another model', async () => {
    const error = new APIConnectionTimeoutError();
    const { ask, asked, breaker } = setup(['one', 'two'], [error, 'ok']);

    await expect(ask()).rejects.toBe(error);
    expect(asked()).toEqual(['one']);
    expect(breaker.failed).toHaveBeenCalledTimes(1);
  });

  it('a cancel during a call is no failure of the model', async () => {
    const { ask, asked, breaker, beforeSend, controller } = setup(['one', 'two'], [down(), 'ok']);
    beforeSend.mockImplementation(() => {
      controller.abort();
      return Promise.resolve();
    });

    await expect(ask()).rejects.toThrow();
    expect(asked()).toEqual(['one']);
    expect(breaker.failed).not.toHaveBeenCalled();
  });

  it('a cancel between two calls stops the second', async () => {
    const { ask, asked, breaker, controller } = setup(['one', 'two'], [down(), 'ok']);
    breaker.failed.mockImplementation(() => {
      controller.abort();
      return Promise.resolve('closed');
    });

    await expect(ask()).rejects.toThrow('AI run aborted');
    expect(asked()).toEqual(['one']);
  });
});

describe('AiModelChain: breakers', () => {
  it('skips an open model', async () => {
    const { ask, asked } = setup(['one', 'two'], ['ok'], { one: { state: 'open' } });

    expect((await ask()).model).toBe('two');
    expect(asked()).toEqual(['two']);
  });

  it('tries the first model when every one is open', async () => {
    const open: BreakerPass = { state: 'open' };
    const { ask, asked, breaker } = setup(['one', 'two'], ['ok'], { one: open, two: open });

    expect((await ask()).model).toBe('one');
    expect(asked()).toEqual(['one']);
    expect(breaker.succeeded).toHaveBeenCalledTimes(1);
  });

  it('goes in order without Redis and asks it once', async () => {
    const { ask, asked, breaker } = setup(['one', 'two'], [down(), 'ok'], {
      one: { state: 'unknown' },
    });

    expect((await ask()).model).toBe('two');
    expect(asked()).toEqual(['one', 'two']);
    expect(breaker.enter).toHaveBeenCalledTimes(1);
  });
});

describe('AiModelChain without a chain', () => {
  it('passes the request on as it is when no model is switched on', async () => {
    const { ask, chat, breaker } = setup([], ['ok']);

    expect((await ask()).model).toBe('env');
    expect(chat.mock.calls[0]![0]).not.toHaveProperty('model');
    expect(chat.mock.calls[0]![0]).not.toHaveProperty('fallback');
    expect(chat.mock.calls[0]![0]).not.toHaveProperty('askedAt');
    expect(chat.mock.calls[0]![0]).not.toHaveProperty('deadlineAt');
    expect(breaker.enter).not.toHaveBeenCalled();
    expect(breaker.succeeded).not.toHaveBeenCalled();
  });

  it('never leaves a workspace’s own provider', async () => {
    const { ask, chat, breaker, list } = setup(['one', 'two'], ['ok']);
    const error = down();
    const own = vi.fn<OwnProvider['chat']>().mockRejectedValue(error);

    await expect(
      ask({ version: 'v1', dailyTokenBudget: null, chat: own as OwnProvider['chat'] }),
    ).rejects.toBe(error);

    expect(own).toHaveBeenCalledTimes(1);
    expect(chat).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(breaker.enter).not.toHaveBeenCalled();
  });
});

describe('AiModelChain logs', () => {
  it('one line per try, without the prompt or the provider’s message', async () => {
    const { ask } = setup(['one', 'two'], [down(), 'ok']);

    await ask();

    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /^chain model=one outcome=unavailable status=503 breaker=closed durationMs=\d+$/,
    );
    expect(lines[1]).toContain('model=two outcome=ok status=200');
    expect(lines.join()).not.toContain(PROMPT);
  });
});

describe('AiChainRequest (UL-868)', () => {
  it('cannot leave out the last check before a send', () => {
    // Checked by `typecheck`: an optional one would let a new handler skip the switch unnoticed.
    expectTypeOf<AiChainRequest<string>['beforeSend']>().toEqualTypeOf<() => Promise<void>>();
    // Nor may one skip the day of the provider that answers (UL-950).
    expectTypeOf<Pick<AiChainRequest<string>, 'countIn'>>().not.toEqualTypeOf<
      Partial<Pick<AiChainRequest<string>, 'countIn'>>
    >();
  });
});

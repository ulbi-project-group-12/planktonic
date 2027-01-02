// UL-539: what the processor does when the provider gate is closed. The whole path on a real
// queue and database is test/integration/ai-provider-gate.int-spec.ts.
import { Logger } from '@nestjs/common';
import { DelayedError, type Job } from 'bullmq';
import { APIConnectionTimeoutError, APIError, APIUserAbortError } from 'openai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import type { SettingsService } from '../../core/settings/settings.service.js';
import type { AiCancelBus } from './ai-cancel.bus.js';
import { OWN_SLOT_WAIT_MS } from './ai-chat-gate.js';
import { AI_DELTA_INTERVAL_MS, AiGenerateProcessor } from './ai-generate.processor.js';
import { AI_MAX_SLEEP_MS } from './gate-sleep.js';
import {
  AiAccessLostError,
  AiEmbedFailedError,
  AiResponseInvalidError,
  AiRunLostError,
  AiSearchTimeoutError,
} from './ai-errors.js';
import { AiTokensSpentError } from './ai-failure.js';
import type { AiHandler, AiHandlerOutput } from './ai-handler.js';
import {
  AI_GENERATION_TIMEOUT_MS,
  AI_QUEUE_MAX_WAIT_MS,
  type AiGenerateJob,
} from './ai-priority.js';
import type { AiRequestRow, AiRequestsRepository } from './ai-requests.repository.js';
import type { AiScopeAccess } from './ai-scope-access.js';
import { AiTokenBudgetUnavailableError } from './ai-token-budget.js';
import { AiTokenBudgetStub } from './ai-token-budget.testing.js';
import { AiDisabledError, AiSwitchUnknownError } from './ai-switch.js';
import { AI_ABORT_GRACE_MS } from './until-aborted.js';
import type { AiModelRest } from './ai-model-rest.js';
import {
  type ProviderGate,
  ProviderGateBusyError,
  ProviderGateUnavailableError,
} from './provider-gate.js';

const NOW = Date.parse('2026-12-21T12:00:00Z');

function row(overrides: Partial<AiRequestRow> = {}): AiRequestRow {
  return {
    id: 'request-1',
    userId: 'user-1',
    kind: 'CATCHUP',
    priority: 1,
    status: 'QUEUED',
    createdAt: new Date(NOW),
    startedAt: null,
    tokensIn: 0,
    tokensOut: 0,
    ...overrides,
  } as AiRequestRow;
}

function setup(request: AiRequestRow, run: AiHandler['run'] = () => new Promise(() => undefined)) {
  /**
   * What the worker knows of `ai.enabled`; a test changes it as a reload would. `old`: the snapshot
   * is past its limit; reading it again helps while the settings are `readable`.
   */
  const ai = { enabled: true, readable: true, old: false };
  const isFresh = () => ai.readable && !ai.old;
  const ensureFresh = vi.fn(() => {
    if (ai.readable) ai.old = false;
    return Promise.resolve(isFresh());
  });
  const settings = {
    isFresh,
    ensureFresh,
    get: () => ai.enabled,
  };
  const repository = {
    find: vi.fn().mockResolvedValue(request),
    claim: vi.fn().mockResolvedValue(true),
    isRunning: vi.fn().mockResolvedValue(true),
    finish: vi.fn().mockResolvedValue(true),
    recordLateTokens: vi.fn().mockResolvedValue(undefined),
    putBack: vi.fn().mockResolvedValue(true),
    requeue: vi.fn().mockResolvedValue(true),
    fail: vi.fn().mockResolvedValue(true),
    queuePosition: vi.fn().mockResolvedValue(3),
    /** The row as the last move left it; a test says so. */
    findSpent: vi.fn().mockResolvedValue(null),
    findOwnProvider: vi.fn().mockResolvedValue(null),
  };
  const gate = {
    peek: vi.fn().mockResolvedValue({ allowed: true }),
    estimateWaitMs: vi.fn().mockResolvedValue(60_000),
    epoch: vi.fn().mockResolvedValue('0'),
    turnMs: vi.fn().mockReturnValue(0),
  };
  const publish = vi.fn();
  const stateOf = vi.fn<AiScopeAccess['stateOf']>().mockResolvedValue('readable');
  const metrics = new MetricsService();
  const cancel: { send: (requestId: string) => void } = { send: () => undefined };
  const cancelBus = {
    listen: (onCancel: (requestId: string) => void) => {
      cancel.send = onCancel;
      return Promise.resolve();
    },
  };
  const budget = new AiTokenBudgetStub();
  const leftMs = vi.fn().mockResolvedValue(0);
  const processor = new AiGenerateProcessor(
    repository as unknown as AiRequestsRepository,
    { stateOf } as unknown as AiScopeAccess,
    { publish } as unknown as RealtimePublisher,
    cancelBus as unknown as AiCancelBus,
    [{ kind: 'CATCHUP', run }],
    gate as unknown as ProviderGate,
    metrics,
    settings as unknown as SettingsService,
    budget,
    { leftMs } as unknown as AiModelRest,
  );
  const moveToDelayed = vi.fn().mockResolvedValue(undefined);
  // Kept between the runs of the job, as Redis does.
  let data: AiGenerateJob = { requestId: request.id };
  const updateData = vi.fn((next: AiGenerateJob) => {
    data = next;
    return Promise.resolve();
  });
  const promote = vi.fn().mockResolvedValue(undefined);
  const job = (attemptsMade = 0, attemptsStarted = 2) =>
    ({
      data,
      updateData,
      attemptsMade,
      attemptsStarted,
      opts: { attempts: 2 },
      moveToDelayed,
      promote,
    }) as unknown as Job<AiGenerateJob>;
  return {
    processor,
    repository,
    gate,
    publish,
    moveToDelayed,
    promote,
    updateData,
    job,
    metrics,
    cancel,
    stateOf,
    settings,
    ai,
    ensureFresh,
    leftMs,
    budget,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(Math, 'random').mockReturnValue(0);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('AiGenerateProcessor with a closed provider gate', () => {
  it('delays the job before the claim and tells the author their place', async () => {
    const { processor, gate, repository, publish, moveToDelayed, job, metrics } = setup(row());
    gate.peek.mockResolvedValue({ allowed: false, reason: 'minute', retryInMs: 20_000 });

    await expect(processor.process(job(), 'token')).rejects.toBeInstanceOf(DelayedError);

    expect(moveToDelayed).toHaveBeenCalledWith(NOW + 20_000, 'token');
    expect(repository.claim).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledWith('user:user-1', 'ai:status', {
      requestId: 'request-1',
      status: 'QUEUED',
      position: 3,
      etaMs: 60_000,
      error: null,
    });
    expect(await metrics.metrics()).toContain(
      'ai_gate_delayed_total{key="chat:shared",reason="minute"} 1',
    );
  });

  it('wakes an interactive request at its queue limit, a background one in steps to the reset', async () => {
    const day = { allowed: false, reason: 'day', retryInMs: 40_000_000 };
    const interactive = setup(row({ createdAt: new Date(NOW - 60_000) }));
    interactive.gate.peek.mockResolvedValue(day);
    await expect(interactive.processor.process(interactive.job(), 't')).rejects.toThrow();
    expect(interactive.moveToDelayed).toHaveBeenCalledWith(
      NOW - 60_000 + AI_QUEUE_MAX_WAIT_MS + 1,
      't',
    );

    const background = setup(row({ priority: 10 }));
    background.gate.peek.mockResolvedValue(day);
    await expect(background.processor.process(background.job(), 't')).rejects.toThrow();
    expect(background.moveToDelayed).toHaveBeenCalledWith(NOW + AI_MAX_SLEEP_MS, 't');
    expect(background.updateData).toHaveBeenCalledWith({
      requestId: 'request-1',
      notBefore: NOW + 40_000_000,
      gate: { key: 'chat:shared', mark: '0 true' },
    });
  });

  it('wakes at the queue limit however late or slow the delay is', async () => {
    const day = { allowed: false, reason: 'day', retryInMs: 40_000_000 };
    for (const leftMs of [60_000, 200]) {
      const limit = NOW + leftMs;
      const { processor, gate, repository, moveToDelayed, updateData, job } = setup(
        row({ createdAt: new Date(limit - AI_QUEUE_MAX_WAIT_MS) }),
      );
      vi.setSystemTime(NOW);
      gate.peek.mockResolvedValue(day);
      repository.queuePosition.mockImplementation(() => {
        vi.setSystemTime(NOW + 2_000);
        return Promise.resolve(3);
      });
      updateData.mockImplementation(() => {
        vi.setSystemTime(NOW + 7_000);
        return Promise.resolve();
      });

      await expect(processor.process(job(), 't')).rejects.toBeInstanceOf(DelayedError);

      expect(updateData).toHaveBeenCalledOnce();
      expect(moveToDelayed).toHaveBeenCalledWith(limit + 1, 't');
    }
  });

  it.each([
    ['before the claim', false],
    ['after a refused call', true],
  ])('ends the request when its last attempt cannot be delayed %s', async (_name, claimed) => {
    const busy = { reason: 'minute', retryInMs: 2_000 } as const;
    const { processor, gate, repository, publish, moveToDelayed, job } = setup(row(), () =>
      Promise.reject(new ProviderGateBusyError(busy)),
    );
    if (!claimed) gate.peek.mockResolvedValue({ allowed: false, ...busy });
    const lost = new Error('Missing lock for job request-1. moveToDelayed');
    moveToDelayed.mockRejectedValue(lost);

    // BullMQ runs it again after the first attempt.
    await expect(processor.process(job(0), 't')).rejects.toBe(lost);
    expect(repository.fail).not.toHaveBeenCalled();

    await expect(processor.process(job(1), 't')).resolves.toBe('ERROR');
    expect(repository.fail).toHaveBeenCalledWith(
      'request-1',
      'QUEUED',
      'ai.generation_failed',
      undefined,
    );
    expect(publish).toHaveBeenLastCalledWith(
      'user:user-1',
      'ai:status',
      expect.objectContaining({ status: 'ERROR' }),
    );
  });

  it('puts a claimed request back as it was when the call is refused', async () => {
    const { processor, repository, moveToDelayed, job } = setup(row(), () =>
      Promise.reject(new ProviderGateBusyError({ reason: 'cooldown', retryInMs: 2000 })),
    );

    // The second attempt, the last one: waiting still ends nothing.
    await expect(processor.process(job(1), 'token')).rejects.toBeInstanceOf(DelayedError);

    expect(repository.putBack).toHaveBeenCalledWith('request-1', null, {
      model: null,
      tokensIn: 0,
      tokensOut: 0,
    });
    expect(repository.fail).not.toHaveBeenCalled();
    expect(moveToDelayed).toHaveBeenCalledWith(NOW + 2000, 'token');
  });

  it('leaves a request cancelled during its run alone', async () => {
    const { processor, repository, moveToDelayed, job } = setup(row(), () =>
      Promise.reject(new ProviderGateBusyError({ reason: 'minute', retryInMs: 2000 })),
    );
    repository.putBack.mockResolvedValue(false);

    await expect(processor.process(job(), 'token')).resolves.toBe('CANCELLED');
    expect(moveToDelayed).not.toHaveBeenCalled();
  });

  it('fails the job as retryable without Redis, and ends the request on the last attempt', async () => {
    const { processor, gate, repository, job } = setup(row());
    gate.peek.mockRejectedValue(new ProviderGateUnavailableError());

    await expect(processor.process(job(0))).rejects.toBeInstanceOf(ProviderGateUnavailableError);
    expect(repository.fail).not.toHaveBeenCalled();

    await expect(processor.process(job(1))).resolves.toBe('ERROR');
    expect(repository.fail).toHaveBeenCalledWith(
      'request-1',
      'QUEUED',
      'ai.generation_failed',
      undefined,
    );
  });

  it('ends a retried interactive request that would wait past its queue limit', async () => {
    const day = { allowed: false, reason: 'day', retryInMs: 40_000_000 };
    const startedAt = new Date(NOW - 50_000);
    const early = setup(row({ createdAt: new Date(NOW - 60_000), startedAt }));
    early.gate.peek.mockResolvedValue(day);
    await expect(early.processor.process(early.job(1), 't')).rejects.toBeInstanceOf(DelayedError);
    expect(early.moveToDelayed).toHaveBeenCalledWith(NOW - 60_000 + AI_QUEUE_MAX_WAIT_MS + 1, 't');

    const late = setup(row({ createdAt: new Date(NOW - AI_QUEUE_MAX_WAIT_MS - 1), startedAt }));
    late.gate.peek.mockResolvedValue(day);
    await expect(late.processor.process(late.job(1), 't')).resolves.toBe('ERROR');
    expect(late.repository.fail).toHaveBeenCalledWith(
      'request-1',
      'QUEUED',
      'ai.queue_timeout',
      undefined,
    );
    expect(late.moveToDelayed).not.toHaveBeenCalled();
  });

  it('tells the place before the job can be taken by another slot', async () => {
    const { processor, gate, publish, moveToDelayed, job } = setup(row());
    gate.peek.mockResolvedValue({ allowed: false, reason: 'minute', retryInMs: 1 });

    await expect(processor.process(job(), 'token')).rejects.toBeInstanceOf(DelayedError);

    expect(publish.mock.invocationCallOrder[0]).toBeLessThan(
      moveToDelayed.mock.invocationCallOrder[0]!,
    );
  });

  it('can still cancel a run that took the job over from a delayed one', async () => {
    const signals: AbortSignal[] = [];
    const run: AiHandler['run'] = ({ signal }) => {
      signals.push(signal);
      return signals.length === 1
        ? Promise.reject(new ProviderGateBusyError({ reason: 'minute', retryInMs: 1 }))
        : new Promise(() => undefined);
    };
    const { processor, moveToDelayed, job, cancel } = setup(row(), run);
    await processor.onApplicationBootstrap();
    let release!: () => void;
    moveToDelayed.mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );

    const first = processor.process(job(), 'one');
    await vi.waitFor(() => {
      expect(moveToDelayed).toHaveBeenCalled();
    });
    void processor.process(job(), 'two');
    await vi.waitFor(() => {
      expect(signals).toHaveLength(2);
    });
    release();
    await expect(first).rejects.toBeInstanceOf(DelayedError);
    cancel.send('request-1');

    expect(signals[1]!.aborted).toBe(true);
  });

  it('observes the queue wait once, at the run the gate lets through', async () => {
    let calls = 0;
    const { processor, repository, job, metrics } = setup(
      row({ createdAt: new Date(NOW - 5_000) }),
      () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new ProviderGateBusyError({ reason: 'minute', retryInMs: 1 }))
          : Promise.resolve({
              result: { text: '', sufficient: true, citations: [] },
              model: 'm',
              tokensIn: 1,
              tokensOut: 1,
            });
      },
    );
    Object.assign(repository, { finish: vi.fn().mockResolvedValue(true) });

    await expect(processor.process(job(), 't')).rejects.toBeInstanceOf(DelayedError);
    await expect(processor.process(job(), 't')).resolves.toBe('DONE');

    const text = await metrics.metrics();
    expect(text).toContain('ai_queue_wait_seconds_count{key="chat:shared"} 1');
    expect(text).toContain('ai_queue_wait_seconds_sum{key="chat:shared"} 5');
  });
});

describe('AiGenerateProcessor: tokens spent before a run failed (UL-548)', () => {
  const spent = { model: 'm', tokensIn: 10, tokensOut: 5 };
  const failing = (cause: unknown) =>
    setup(row(), () => Promise.reject(new AiTokensSpentError('m', 10, 5, { cause })));
  const busy = new ProviderGateBusyError({ reason: 'cooldown', retryInMs: 2_000 });
  const down = APIError.generate(503, { error: {} }, undefined, new Headers());

  it('are stored as the request goes back to wait', async () => {
    const { processor, repository, moveToDelayed, job } = failing(busy);

    await expect(processor.process(job(1), 't')).rejects.toBeInstanceOf(DelayedError);

    expect(repository.putBack).toHaveBeenCalledExactlyOnceWith('request-1', null, spent);
    expect(repository.recordLateTokens).not.toHaveBeenCalled();
    expect(moveToDelayed).toHaveBeenCalledWith(NOW + 2_000, 't');
  });

  it.each([
    ['going back to wait', busy, 'putBack'],
    ['going back for a retry', down, 'requeue'],
  ] as const)('are added to a request cancelled just before %s', async (_name, cause, move) => {
    const { processor, repository, job } = failing(cause);
    repository[move].mockResolvedValue(false);

    await expect(processor.process(job(), 't')).resolves.toBe('CANCELLED');

    expect(repository.recordLateTokens).toHaveBeenCalledExactlyOnceWith('request-1', spent);
  });

  it('are added to a request that ended during its run, and nothing else is', async () => {
    const { processor, repository, job } = failing(new AiRunLostError());

    await expect(processor.process(job(), 't')).resolves.toBe('SKIPPED');

    expect(repository.recordLateTokens).toHaveBeenCalledExactlyOnceWith('request-1', spent);
    expect(repository.fail).not.toHaveBeenCalled();
  });
});

describe('AiGenerateProcessor: what is stored', () => {
  const result = { text: 'ok', sufficient: true, citations: [] };
  const tokens = { model: 'm', tokensIn: 10, tokensOut: 5 };

  it('keeps with the answer where its sources came from, if the handler says it', async () => {
    const readScope = { channelIds: ['c1'], projectIds: [] };
    const { processor, repository, job } = setup(row(), () =>
      Promise.resolve({ result, readScope, ...tokens }),
    );
    await processor.process(job(), 't');
    expect(repository.finish).toHaveBeenCalledWith(
      'request-1',
      { answer: result, readScope },
      tokens,
    );
  });

  it('stores the answer alone otherwise', async () => {
    const { processor, repository, job } = setup(row(), () =>
      Promise.resolve({ result, ...tokens }),
    );
    await processor.process(job(), 't');
    expect(repository.finish).toHaveBeenCalledWith('request-1', result, tokens);
  });
});

describe('AiGenerateProcessor: the deadline and the last access check (UL-409)', () => {
  const output = {
    result: { text: 'late', sufficient: true, citations: [] },
    model: 'm',
    tokensIn: 10,
    tokensOut: 5,
  };
  const spent = { model: 'm', tokensIn: 10, tokensOut: 5 };
  /** A handler that ignores its signal and answers when told to. */
  function slowHandler() {
    let answer!: () => void;
    const run: AiHandler['run'] = () =>
      new Promise((resolve) => {
        answer = () => {
          resolve(output);
        };
      });
    return {
      run,
      answer: () => {
        answer();
      },
    };
  }

  it('ends a run that answers past the deadline in a timeout, with its tokens', async () => {
    const { run, answer } = slowHandler();
    const { processor, repository, job } = setup(row(), run);
    const outcome = processor.process(job());
    await vi.advanceTimersByTimeAsync(AI_GENERATION_TIMEOUT_MS);
    answer();

    await expect(outcome).resolves.toBe('ERROR');
    expect(repository.finish).not.toHaveBeenCalled();
    expect(repository.fail).toHaveBeenCalledWith(
      'request-1',
      'RUNNING',
      'ai.provider_timeout',
      spent,
    );
  });

  it('tells the handler when that is', async () => {
    const run = vi.fn<AiHandler['run']>().mockResolvedValue(output);
    const { processor, job } = setup(row(), run);
    const startedAt = performance.now();

    await processor.process(job());

    expect(run.mock.calls[0]![0].deadlineAt).toBe(startedAt + AI_GENERATION_TIMEOUT_MS);
  });

  it('counts the tokens of a run cancelled as it answered', async () => {
    const { run, answer } = slowHandler();
    const { processor, repository, job, cancel } = setup(row(), run);
    await processor.onApplicationBootstrap();
    const outcome = processor.process(job());
    await vi.advanceTimersByTimeAsync(0);
    cancel.send('request-1');
    answer();

    await expect(outcome).resolves.toBe('CANCELLED');
    expect(repository.finish).not.toHaveBeenCalled();
    expect(repository.recordLateTokens).toHaveBeenCalledWith('request-1', spent);
  });

  it('lets the handler ask for access again, and ends the request when it is gone', async () => {
    const { processor, repository, job, stateOf } = setup(row(), async ({ confirmAccess }) => {
      await confirmAccess();
      return output;
    });
    await expect(processor.process(job())).resolves.toBe('DONE');

    stateOf.mockResolvedValueOnce('readable').mockResolvedValueOnce('denied');
    await expect(processor.process(job())).resolves.toBe('ERROR');
    expect(repository.fail).toHaveBeenCalledWith('request-1', 'RUNNING', 'ai.generation_failed', {
      model: null,
      tokensIn: 0,
      tokensOut: 0,
    });
  });

  it('says that the source was deleted, before the run and before a send (UL-935)', async () => {
    const send = vi.fn();
    const { processor, repository, job, stateOf } = setup(row(), async ({ confirmAccess }) => {
      await confirmAccess();
      send();
      return output;
    });
    const nothing = { model: null, tokensIn: 0, tokensOut: 0 };

    stateOf.mockResolvedValueOnce('gone');
    await expect(processor.process(job())).resolves.toBe('ERROR');
    expect(repository.claim).not.toHaveBeenCalled();
    expect(repository.fail).toHaveBeenLastCalledWith(
      'request-1',
      'QUEUED',
      'ai.source_gone',
      undefined,
    );

    stateOf.mockResolvedValueOnce('readable').mockResolvedValueOnce('gone');
    await expect(processor.process(job())).resolves.toBe('ERROR');
    expect(repository.fail).toHaveBeenLastCalledWith(
      'request-1',
      'RUNNING',
      'ai.source_gone',
      nothing,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('sends nothing and writes nothing once the request is no longer its own (UL-847)', async () => {
    const send = vi.fn();
    const { processor, repository, publish, job } = setup(row(), async ({ confirmAccess }) => {
      await confirmAccess();
      send();
      return output;
    });
    repository.isRunning.mockResolvedValue(false);

    await expect(processor.process(job())).resolves.toBe('SKIPPED');

    expect(repository.claim).toHaveBeenCalledExactlyOnceWith('request-1', new Date(NOW));
    expect(repository.isRunning).toHaveBeenCalledExactlyOnceWith('request-1', new Date(NOW));
    expect(send).not.toHaveBeenCalled();
    expect(repository.fail).not.toHaveBeenCalled();
    expect(repository.finish).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      'user:user-1',
      'ai:status',
      expect.objectContaining({ status: 'RUNNING' }),
    );
  });
});

describe('AiGenerateProcessor and the switch ai.enabled (UL-868)', () => {
  const output: AiHandlerOutput = {
    result: { text: 'ok', sufficient: true, citations: [] },
    model: 'm',
    tokensIn: 10,
    tokensOut: 5,
  };
  const none = { model: null, tokensIn: 0, tokensOut: 0 };
  const ended = {
    requestId: 'request-1',
    status: 'ERROR',
    error: expect.objectContaining({ code: 'ai.disabled' }) as unknown,
  };

  it.each([
    ['a fresh request', {}],
    [
      'one that waited past its queue limit',
      { createdAt: new Date(NOW - 2 * AI_QUEUE_MAX_WAIT_MS) },
    ],
    ['one of a kind without a handler', { kind: 'QA' }],
  ] as const)('ends %s from the queue without a call', async (_name, change) => {
    const run = vi.fn<AiHandler['run']>();
    const { processor, repository, gate, publish, job, ai } = setup(row(change), run);
    ai.enabled = false;

    await expect(processor.process(job(), 't')).resolves.toBe('ERROR');

    expect(repository.fail).toHaveBeenCalledExactlyOnceWith(
      'request-1',
      'QUEUED',
      'ai.disabled',
      undefined,
    );
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      'user:user-1',
      'ai:status',
      expect.objectContaining(ended),
    );
    expect(gate.peek).not.toHaveBeenCalled();
    expect(repository.claim).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('ends a request that was delayed while the switch went off', async () => {
    const run = vi.fn<AiHandler['run']>();
    const { processor, repository, gate, job, ai } = setup(row(), run);
    gate.peek.mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 20_000 });
    await expect(processor.process(job(), 't')).rejects.toBeInstanceOf(DelayedError);
    ai.enabled = false;

    await expect(processor.process(job(), 't')).resolves.toBe('ERROR');

    expect(repository.fail).toHaveBeenCalledWith('request-1', 'QUEUED', 'ai.disabled', undefined);
    expect(run).not.toHaveBeenCalled();
  });

  it('waits while the settings are not read yet, then does what they say', async () => {
    const run = vi.fn<AiHandler['run']>().mockResolvedValue(output);
    const { processor, repository, gate, moveToDelayed, job, ai } = setup(row(), run);
    ai.readable = false;

    // The last attempt: waiting spends none.
    await expect(processor.process(job(1), 't')).rejects.toBeInstanceOf(DelayedError);

    expect(moveToDelayed).toHaveBeenCalledExactlyOnceWith(NOW + 5_000, 't');
    expect(gate.peek).not.toHaveBeenCalled();
    expect(repository.claim).not.toHaveBeenCalled();
    expect(repository.fail).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();

    ai.readable = true;
    await expect(processor.process(job(1), 't')).resolves.toBe('DONE');
  });

  it.each([
    ['has not started', null],
    ['has started once', new Date(NOW - AI_QUEUE_MAX_WAIT_MS)],
  ])('ends an interactive request that %s past its queue limit', async (_name, startedAt) => {
    const { processor, repository, moveToDelayed, job, ai } = setup(
      row({ createdAt: new Date(NOW - AI_QUEUE_MAX_WAIT_MS - 1), startedAt }),
    );
    ai.readable = false;

    await expect(processor.process(job(), 't')).resolves.toBe('ERROR');

    expect(repository.fail).toHaveBeenCalledWith(
      'request-1',
      'QUEUED',
      'ai.queue_timeout',
      undefined,
    );
    expect(moveToDelayed).not.toHaveBeenCalled();
  });

  it.each([
    ['the daily limit', 'day'],
    // Not known to the gate, which would let the job through.
    ['overloaded models', 'models'],
  ] as const)('sleeps out a long wait for %s in steps, then runs', async (_name, reason) => {
    const waitMs = 2.5 * AI_MAX_SLEEP_MS;
    const run = vi.fn<AiHandler['run']>().mockResolvedValue(output);
    const t = setup(row({ priority: 5 }), run);
    if (reason === 'day') {
      t.gate.peek.mockResolvedValueOnce({ allowed: false, reason, retryInMs: waitMs });
    } else {
      run.mockRejectedValueOnce(new ProviderGateBusyError({ reason, retryInMs: waitMs }, null));
    }
    const wake = async (at: number) => {
      vi.setSystemTime(at);
      await expect(t.processor.process(t.job(), 't')).rejects.toBeInstanceOf(DelayedError);
    };

    await wake(NOW);
    const before = [t.gate.peek, t.repository.claim, t.publish, run].map(
      (mock) => mock.mock.calls.length,
    );
    await wake(NOW + AI_MAX_SLEEP_MS);
    await wake(NOW + 2 * AI_MAX_SLEEP_MS);

    expect(t.moveToDelayed.mock.calls.map(([at]: number[]) => at)).toEqual([
      NOW + AI_MAX_SLEEP_MS,
      NOW + 2 * AI_MAX_SLEEP_MS,
      NOW + waitMs,
    ]);
    // A step asks and tells nothing, and is not a new delay of the metric.
    expect(
      [t.gate.peek, t.repository.claim, t.publish, run].map((mock) => mock.mock.calls.length),
    ).toEqual(before);
    expect(await t.metrics.metrics()).toContain(
      `ai_gate_delayed_total{key="chat:shared",reason="${reason}"} 1`,
    );

    vi.setSystemTime(NOW + waitMs);
    await expect(t.processor.process(t.job(), 't')).resolves.toBe('DONE');
  });

  it('ends a request at the next step of its long wait once the switch is off', async () => {
    const { processor, repository, gate, job, ai } = setup(row({ priority: 5 }));
    gate.peek.mockResolvedValueOnce({ allowed: false, reason: 'day', retryInMs: 40_000_000 });
    await expect(processor.process(job(), 't')).rejects.toBeInstanceOf(DelayedError);
    ai.enabled = false;
    vi.setSystemTime(NOW + AI_MAX_SLEEP_MS);

    await expect(processor.process(job(), 't')).resolves.toBe('ERROR');
    expect(repository.fail).toHaveBeenCalledWith('request-1', 'QUEUED', 'ai.disabled', undefined);
  });

  /** A handler that sends `calls` texts, each after the check, as the model chain does. */
  function sending(calls: number, wrap: (error: unknown) => unknown = (error) => error) {
    const send = vi.fn();
    const run: AiHandler['run'] = async ({ confirmAccess }) => {
      for (let i = 0; i < calls; i += 1) {
        try {
          await confirmAccess();
        } catch (error) {
          throw wrap(error);
        }
        send();
      }
      return output;
    };
    return { send, run };
  }

  it('sends nothing when the switch goes off during the last queries before the call', async () => {
    const { send, run } = sending(1);
    const { processor, repository, publish, job, ai } = setup(row(), run);
    repository.isRunning.mockImplementation(() => {
      ai.enabled = false;
      return Promise.resolve(true);
    });

    // The first of two attempts: it is not put back for the second.
    await expect(processor.process(job(0), 't')).resolves.toBe('ERROR');

    expect(send).not.toHaveBeenCalled();
    expect(repository.requeue).not.toHaveBeenCalled();
    expect(repository.fail).toHaveBeenCalledExactlyOnceWith(
      'request-1',
      'RUNNING',
      'ai.disabled',
      none,
    );
    expect(publish).toHaveBeenLastCalledWith(
      'user:user-1',
      'ai:status',
      expect.objectContaining(ended),
    );
  });

  it('stops between two calls, and keeps the tokens of the first in the chain’s error', async () => {
    const { send, run } = sending(2, (cause) => new AiTokensSpentError('first', 10, 5, { cause }));
    const { processor, repository, job, ai } = setup(row(), run);
    send.mockImplementation(() => {
      ai.enabled = false;
    });

    await expect(processor.process(job(0), 't')).resolves.toBe('ERROR');

    expect(send).toHaveBeenCalledTimes(1);
    expect(repository.requeue).not.toHaveBeenCalled();
    expect(repository.fail).toHaveBeenCalledExactlyOnceWith('request-1', 'RUNNING', 'ai.disabled', {
      model: 'first',
      tokensIn: 10,
      tokensOut: 5,
    });
  });

  it('adds the tokens of the first call to a request that ended before the switch stopped it', async () => {
    const { send, run } = sending(2, (cause) => new AiTokensSpentError('first', 10, 5, { cause }));
    const { processor, repository, publish, job, ai } = setup(row(), run);
    send.mockImplementation(() => {
      ai.enabled = false;
    });
    // The sweep or a cancel moved the row first.
    repository.fail.mockResolvedValue(false);

    await processor.process(job(0), 't');

    expect(repository.recordLateTokens).toHaveBeenCalledExactlyOnceWith('request-1', {
      model: 'first',
      tokensIn: 10,
      tokensOut: 5,
    });
    expect(publish).not.toHaveBeenCalledWith(
      'user:user-1',
      'ai:status',
      expect.objectContaining({ status: 'ERROR' }),
    );
  });

  it.each([
    ['the first call', 1, 0],
    ['the next model', 2, 1],
  ])('puts a request back when the settings got too old before %s', async (_name, calls, sent) => {
    const { send, run } = sending(calls);
    const t = setup(row(), run);
    // Reading them again would work. It must not be tried here: the text would wait for it.
    if (sent === 0) {
      t.repository.isRunning.mockImplementationOnce(() => {
        t.ai.old = true;
        return Promise.resolve(true);
      });
    } else {
      send.mockImplementationOnce(() => {
        t.ai.old = true;
      });
    }

    // The last attempt: going back spends none.
    await expect(t.processor.process(t.job(1), 't')).rejects.toBeInstanceOf(DelayedError);

    expect(send).toHaveBeenCalledTimes(sent);
    expect(t.ensureFresh).toHaveBeenCalledTimes(1);
    expect(t.repository.putBack).toHaveBeenCalledExactlyOnceWith('request-1', null, none);
    expect(t.moveToDelayed).toHaveBeenCalledExactlyOnceWith(NOW + 5_000, 't');
    expect(t.repository.fail).not.toHaveBeenCalled();
    expect(t.publish).toHaveBeenLastCalledWith(
      'user:user-1',
      'ai:status',
      expect.objectContaining({ status: 'QUEUED', position: 3 }),
    );
    expect(await t.metrics.metrics()).not.toContain('ai_gate_delayed_total{');

    await expect(t.processor.process(t.job(1), 't')).resolves.toBe('DONE');
  });

  it.each([
    ['tokens were spent', false, 0, 'QUEUED'],
    ['tokens were spent in the last attempt', false, 1, 'ERROR'],
    ['a bad answer was paid for', true, 0, 'ERROR'],
  ] as const)(
    'keeps the tokens when the settings got too old after %s',
    async (_name, final, attempt, status) => {
      const { send, run } = sending(
        2,
        (cause) => new AiTokensSpentError('first', 10, 5, { cause, final }),
      );
      const { processor, repository, job, ai } = setup(row(), run);
      send.mockImplementation(() => {
        ai.old = true;
      });
      const tokens = { model: 'first', tokensIn: 10, tokensOut: 5 };

      const outcome = await processor.process(job(attempt), 't').catch((error: unknown) => error);

      expect(send).toHaveBeenCalledTimes(1);
      expect(repository.putBack).not.toHaveBeenCalled();
      if (status === 'QUEUED') {
        // BullMQ's next attempt, not a free wait.
        expect(outcome).toBeInstanceOf(Error);
        expect(outcome).not.toBeInstanceOf(DelayedError);
        expect(repository.requeue).toHaveBeenCalledExactlyOnceWith('request-1', tokens);
      } else {
        expect(outcome).toBe('ERROR');
        expect(repository.requeue).not.toHaveBeenCalled();
        expect(repository.fail).toHaveBeenCalledExactlyOnceWith(
          'request-1',
          'RUNNING',
          'ai.generation_failed',
          tokens,
        );
      }
    },
  );

  it('leaves a request cancelled meanwhile alone when the settings got too old', async () => {
    const { run } = sending(1);
    const t = setup(row(), run);
    await t.processor.onApplicationBootstrap();
    t.repository.isRunning.mockImplementation(() => {
      t.ai.old = true;
      t.cancel.send('request-1');
      return Promise.resolve(true);
    });

    await expect(t.processor.process(t.job(), 't')).resolves.toBe('CANCELLED');
    expect(t.repository.putBack).not.toHaveBeenCalled();
    expect(t.moveToDelayed).not.toHaveBeenCalled();
  });

  it('leaves a request that ended just before it goes back for the settings alone', async () => {
    const { run } = sending(1);
    const t = setup(row(), run);
    t.repository.isRunning.mockImplementation(() => {
      t.ai.old = true;
      return Promise.resolve(true);
    });
    t.repository.putBack.mockResolvedValue(false);

    await expect(t.processor.process(t.job(), 't')).resolves.toBe('CANCELLED');

    expect(t.moveToDelayed).not.toHaveBeenCalled();
    expect(t.publish).not.toHaveBeenCalledWith(
      'user:user-1',
      'ai:status',
      expect.objectContaining({ status: 'QUEUED' }),
    );
  });

  it('checks access after the wait for the settings at the start', async () => {
    const run = vi.fn<AiHandler['run']>();
    const { processor, repository, job, ai, ensureFresh, stateOf } = setup(row(), run);
    ensureFresh.mockImplementation(() => {
      stateOf.mockResolvedValue('denied');
      return Promise.resolve(ai.enabled);
    });

    await expect(processor.process(job(), 't')).resolves.toBe('ERROR');
    expect(repository.claim).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('stores the answer of a call that was sent before the switch went off', async () => {
    const { send, run } = sending(1);
    const { processor, repository, job, ai } = setup(row(), run);
    send.mockImplementation(() => {
      ai.enabled = false;
    });

    await expect(processor.process(job(), 't')).resolves.toBe('DONE');
    expect(repository.fail).not.toHaveBeenCalled();
  });

  it('leaves a request that is no longer its own alone, switched off or not', async () => {
    const { send, run } = sending(1);
    const { processor, repository, job, ai } = setup(row(), run);
    repository.isRunning.mockImplementation(() => {
      ai.enabled = false;
      return Promise.resolve(false);
    });

    await expect(processor.process(job(), 't')).resolves.toBe('SKIPPED');
    expect(send).not.toHaveBeenCalled();
    expect(repository.fail).not.toHaveBeenCalled();
  });
});

describe('AiGenerateProcessor and the token budget (UL-386)', () => {
  const result = { text: 'ok', sufficient: true, citations: [] };
  const answers =
    (output: Partial<AiHandlerOutput> = {}): AiHandler['run'] =>
    () =>
      Promise.resolve({ result, model: 'm', tokensIn: 10, tokensOut: 5, ...output });
  const rejects =
    (error: Error): AiHandler['run'] =>
    () =>
      Promise.reject(error);
  const down = APIError.generate(503, { error: {} }, undefined, new Headers());

  /** The rows of `setup`, with the tokens every move stored added up as the database does. */
  function budgeted(run: AiHandler['run'], request = row(), earlier = 0) {
    const all = setup(request, run);
    const state = { status: request.status, tokensIn: earlier, tokensOut: 0 };
    const { repository } = all;
    const add = (tokens?: { tokensIn: number; tokensOut: number }) => {
      state.tokensIn += tokens?.tokensIn ?? 0;
      state.tokensOut += tokens?.tokensOut ?? 0;
    };
    const move = (from: string, to: AiRequestRow['status'], tokens?: typeof state) => {
      if (state.status !== from) return Promise.resolve(false);
      state.status = to;
      add(tokens);
      return Promise.resolve(true);
    };
    repository.claim.mockImplementation(() => move('QUEUED', 'RUNNING'));
    repository.finish.mockImplementation((_id, _result, tokens: typeof state) =>
      move('RUNNING', 'DONE', tokens),
    );
    repository.fail.mockImplementation((_id, from: string, _code, tokens?: typeof state) =>
      move(from, 'ERROR', tokens),
    );
    repository.requeue.mockImplementation((_id, tokens: typeof state) =>
      move('RUNNING', 'QUEUED', tokens),
    );
    repository.putBack.mockImplementation((_id, _startedAt, tokens: typeof state) =>
      move('RUNNING', 'QUEUED', tokens),
    );
    repository.recordLateTokens.mockImplementation((_id, tokens: typeof state) => {
      add(tokens);
      return Promise.resolve();
    });
    repository.findSpent.mockImplementation(() => Promise.resolve({ ...state }));
    return { ...all, state };
  }

  it.each([
    ['an answer', answers(), 'DONE', ['settle request-1 15']],
    [
      'an answer without usage',
      answers({ tokensIn: 0, tokensOut: 0 }),
      'DONE',
      ['keep request-1', 'settle request-1 0'],
    ],
    [
      'an answer after another model’s without usage',
      answers({ unmetered: true }),
      'DONE',
      ['keep request-1', 'settle request-1 15'],
    ],
    [
      'an ending without a model call',
      answers({ model: null, tokensIn: 0, tokensOut: 0 }),
      'DONE',
      ['settle request-1 0'],
    ],
    [
      'an access lost before the call',
      rejects(new AiAccessLostError()),
      'ERROR',
      ['settle request-1 0'],
    ],
    [
      'a question that could not be embedded in time',
      rejects(new AiEmbedFailedError('APIConnectionTimeoutError', undefined)),
      'ERROR',
      ['settle request-1 0'],
    ],
    ['a refused key', rejects(httpError(401)), 'ERROR', ['settle request-1 0']],
    [
      'a bad answer',
      rejects(new AiTokensSpentError('m', 7, 2, { cause: httpError(401) })),
      'ERROR',
      ['settle request-1 9'],
    ],
    [
      'a bad answer without usage',
      rejects(new AiResponseInvalidError('not_json', 'm', 0, 0)),
      'ERROR',
      ['keep request-1', 'settle request-1 0'],
    ],
  ])('settles %s with what it cost', async (_name, run, status, calls) => {
    const { processor, job, budget } = budgeted(run);

    await expect(processor.process(job(1), 't')).resolves.toBe(status);

    expect(budget.calls).toEqual(calls);
  });

  it('does not run a search that timed out again, and gives the reservation back (UL-1082)', async () => {
    const { processor, job, budget, repository } = budgeted(rejects(new AiSearchTimeoutError()));

    // The first of two attempts: it ends the request, so BullMQ has nothing to retry.
    await expect(processor.process(job(0), 't')).resolves.toBe('ERROR');

    expect(repository.requeue).not.toHaveBeenCalled();
    expect(repository.fail).toHaveBeenCalledWith(
      'request-1',
      'RUNNING',
      'ai.generation_failed',
      expect.objectContaining({ tokensIn: 0, tokensOut: 0 }),
    );
    expect(budget.calls).toEqual(['settle request-1 0']);
  });

  it('gives the whole reservation back when no model was asked', async () => {
    const { processor, job, budget } = budgeted(rejects(new Error('the thread is gone')));

    await processor.process(job(), 't');

    expect(budget.calls).toEqual(['settle request-1 0']);
  });

  it('charges the reservation when we stopped waiting for the provider', async () => {
    const { processor, job, budget } = budgeted(rejects(new APIConnectionTimeoutError()));

    await processor.process(job(1), 't');

    expect(budget.calls).toEqual(['keep request-1', 'settle request-1 0']);
  });

  it('charges the reservation of a call that a cancel stopped', async () => {
    const run: AiHandler['run'] = ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new APIUserAbortError());
        });
      });
    const { processor, job, budget, cancel, state } = budgeted(run);
    await processor.onApplicationBootstrap();
    const outcome = processor.process(job(), 't');
    await vi.advanceTimersByTimeAsync(0);
    state.status = 'CANCELLED';
    cancel.send('request-1');

    await expect(outcome).resolves.toBe('CANCELLED');
    expect(budget.calls).toEqual(['keep request-1', 'settle request-1 0']);
  });

  it('adds the tokens of an answer that came after a cancel, then settles once', async () => {
    const { processor, job, budget, state } = budgeted(() => {
      state.status = 'CANCELLED';
      return Promise.resolve({ result, model: 'm', tokensIn: 10, tokensOut: 5 });
    });

    await expect(processor.process(job(), 't')).resolves.toBe('CANCELLED');
    expect(budget.calls).toEqual(['settle request-1 15']);
  });

  it('keeps the reservation for the second attempt, and settles both at its end', async () => {
    let attempt = 0;
    const { processor, job, budget } = budgeted(() => {
      attempt += 1;
      return attempt === 1
        ? Promise.reject(new AiTokensSpentError('m', 20, 0, { cause: down }))
        : Promise.resolve({ result, model: 'm', tokensIn: 10, tokensOut: 5 });
    });

    await expect(processor.process(job(0), 't')).rejects.toThrow(/retrying/);
    expect(budget.calls).toEqual([]);

    await expect(processor.process(job(1), 't')).resolves.toBe('DONE');
    expect(budget.calls).toEqual(['settle request-1 35']);
  });

  it('settles nothing while the request goes back to wait', async () => {
    const busy = new ProviderGateBusyError({ reason: 'minute', retryInMs: 2_000 });
    const { processor, job, budget } = budgeted(rejects(busy));

    await expect(processor.process(job(), 't')).rejects.toBeInstanceOf(DelayedError);
    expect(budget.calls).toEqual([]);
  });

  it('settles a request that ends in the queue with what an earlier attempt spent', async () => {
    const { processor, job, budget, ai } = budgeted(answers(), row(), 40);
    ai.enabled = false;

    await expect(processor.process(job(), 't')).resolves.toBe('ERROR');
    expect(budget.calls).toEqual(['settle request-1 40']);
  });

  it('leaves a request found RUNNING to the run it belongs to', async () => {
    const { processor, job, budget, repository } = budgeted(
      answers(),
      row({ status: 'RUNNING', startedAt: new Date(NOW) }),
    );

    await processor.process(job(), 't');

    expect(repository.fail).toHaveBeenCalled();
    expect(budget.calls).toEqual([]);
  });

  it('keeps the tokens of an answer after a cancel when they could not be added at once', async () => {
    let answer!: () => void;
    const { processor, job, budget, cancel, repository, state } = budgeted(
      () =>
        new Promise((resolve) => {
          answer = () => {
            resolve({ result, model: 'm', tokensIn: 10, tokensOut: 5 });
          };
        }),
    );
    repository.recordLateTokens.mockRejectedValueOnce(new Error('database is away'));
    await processor.onApplicationBootstrap();
    const outcome = processor.process(job(), 't');
    await vi.advanceTimersByTimeAsync(0);
    state.status = 'CANCELLED';
    cancel.send('request-1');
    answer();

    await expect(outcome).resolves.toBe('CANCELLED');
    expect(budget.calls).toEqual(['settle request-1 15']);
  });

  it('counts a whole reservation in the row when Redis does not keep it', async () => {
    const { processor, job, budget, repository } = budgeted(answers({ tokensIn: 0, tokensOut: 0 }));
    budget.keeps = false;

    await expect(processor.process(job(), 't')).resolves.toBe('DONE');

    expect(repository.finish).toHaveBeenCalledWith('request-1', expect.anything(), {
      model: 'm',
      tokensIn: 10_000,
      tokensOut: 0,
    });
    expect(budget.calls).toEqual(['keep request-1', 'settle request-1 10000']);
  });

  it('holds that over a retry, for the second attempt and for a cancel before it', async () => {
    let attempt = 0;
    const { processor, job, budget, state } = budgeted(() => {
      attempt += 1;
      return attempt === 1
        ? Promise.reject(new APIConnectionTimeoutError())
        : Promise.resolve({ result, model: 'm', tokensIn: 10, tokensOut: 5 });
    });
    budget.keeps = false;

    await expect(processor.process(job(0), 't')).rejects.toThrow(/retrying/);
    // What the api would settle a cancel with.
    expect(state).toMatchObject({ status: 'QUEUED', tokensIn: 10_000 });

    await expect(processor.process(job(1), 't')).resolves.toBe('DONE');
    expect(budget.calls).toEqual(['keep request-1', 'settle request-1 10015']);
  });

  it('settles a paid answer that could not be stored', async () => {
    const { processor, job, budget, repository } = budgeted(answers());
    repository.finish.mockRejectedValue(new Error('database is away'));

    await expect(processor.process(job(1), 't')).resolves.toBe('ERROR');

    expect(repository.fail).toHaveBeenCalledWith('request-1', 'RUNNING', 'ai.generation_failed', {
      model: 'm',
      tokensIn: 10,
      tokensOut: 5,
    });
    expect(budget.calls).toEqual(['settle request-1 15']);
  });

  it('answers the user even when the row cannot be read again', async () => {
    const { processor, job, budget, publish, repository } = budgeted(answers());
    repository.findSpent.mockRejectedValue(new Error('database is away'));

    await expect(processor.process(job(), 't')).resolves.toBe('DONE');

    expect(publish).toHaveBeenLastCalledWith(
      'user:user-1',
      'ai:status',
      expect.objectContaining({ status: 'DONE' }),
    );
    expect(budget.calls).toEqual([]);
  });
});

describe('AiGenerateProcessor, turns and releases of the gate (UL-848)', () => {
  const MINUTE = { allowed: false, reason: 'minute', retryInMs: 20_000 } as const;
  const DAY = { allowed: false, reason: 'day', retryInMs: 40_000_000 } as const;
  const sleeps = (t: ReturnType<typeof setup>, ...args: Parameters<typeof t.job>) =>
    expect(t.processor.process(t.job(...args), 't')).rejects.toBeInstanceOf(DelayedError);
  const output: AiHandlerOutput = {
    result: { text: 'ok', sufficient: true, citations: [] },
    model: 'm',
    tokensIn: 1,
    tokensOut: 1,
  };

  it('wakes a request for the window of its place in the line', async () => {
    const t = setup(row({ priority: 5 }));
    t.gate.peek.mockResolvedValue(MINUTE);
    t.repository.queuePosition.mockResolvedValue(25);
    t.gate.turnMs.mockReturnValue(60_050);

    await sleeps(t);

    expect(t.gate.turnMs).toHaveBeenCalledExactlyOnceWith(5, 25);
    expect(t.moveToDelayed).toHaveBeenCalledExactlyOnceWith(NOW + 80_050, 't');
  });

  it('takes the next window when its place is not known, and keeps the limit of a person', async () => {
    const t = setup(row({ createdAt: new Date(NOW - AI_QUEUE_MAX_WAIT_MS + 50_000) }));
    t.gate.peek.mockResolvedValue(MINUTE);
    t.repository.queuePosition.mockRejectedValue(new Error('database is away'));
    t.gate.turnMs.mockReturnValue(3_600_000);

    await sleeps(t);

    expect(t.gate.turnMs).toHaveBeenCalledExactlyOnceWith(1, 1);
    expect(t.moveToDelayed).toHaveBeenCalledExactlyOnceWith(NOW + 50_001, 't');
  });

  it('asks no turn for a day, a pause or the gate of the embeddings', async () => {
    const run = vi.fn<AiHandler['run']>();
    run.mockRejectedValue(new ProviderGateBusyError(MINUTE, 'embed:shared'));
    const embed = setup(row(), run);
    await sleeps(embed);
    const day = setup(row({ priority: 5 }));
    day.gate.peek.mockResolvedValue(DAY);
    await sleeps(day);

    expect(embed.gate.turnMs).not.toHaveBeenCalled();
    expect(day.gate.turnMs).not.toHaveBeenCalled();
    expect(await embed.metrics.metrics()).toContain(
      'ai_gate_delayed_total{key="embed:shared",reason="minute"} 1',
    );
  });

  describe('a request that finds a line', () => {
    const room = { left: 2, nextWindowInMs: 20_000 };

    it('joins it at its first start when the line is longer than the calls left', async () => {
      const t = setup(row());
      t.gate.peek.mockResolvedValue({ allowed: true, room });

      await sleeps(t, 0, 1);

      expect(t.repository.claim).not.toHaveBeenCalled();
      // The two before it take what is left now.
      expect(t.gate.turnMs).toHaveBeenCalledExactlyOnceWith(1, 1);
      expect(t.moveToDelayed).toHaveBeenCalledExactlyOnceWith(NOW + 20_000, 't');
      expect(t.publish).toHaveBeenCalledExactlyOnceWith(
        'user:user-1',
        'ai:status',
        expect.objectContaining({ status: 'QUEUED', position: 3 }),
      );
    });

    it.each([
      ['there are calls for everybody before it', { ...room, left: 3 }, 1, 3],
      ['it has waited once', room, 2, 3],
      ['nobody knows its place', room, 1, null],
    ])('runs when %s', async (_name, left, started, position) => {
      const t = setup(row(), vi.fn<AiHandler['run']>().mockResolvedValue(output));
      t.gate.peek.mockResolvedValue({ allowed: true, room: left });
      if (position === null) t.repository.queuePosition.mockRejectedValue(new Error('away'));

      await expect(t.processor.process(t.job(0, started), 't')).resolves.toBe('DONE');
      expect(t.moveToDelayed).not.toHaveBeenCalled();
    });
  });

  it('goes to the gate at once when it was released during a long sleep', async () => {
    const t = setup(row({ priority: 5 }), vi.fn<AiHandler['run']>().mockResolvedValue(output));
    t.gate.peek.mockResolvedValueOnce(DAY);
    await sleeps(t);

    vi.setSystemTime(NOW + 1_000);
    await sleeps(t);
    expect(t.gate.peek).toHaveBeenCalledTimes(1);

    t.gate.epoch.mockResolvedValue('1');
    await expect(t.processor.process(t.job(), 't')).resolves.toBe('DONE');
  });

  it('does the same when the limits changed while no worker was there to hear it', async () => {
    const t = setup(row({ priority: 5 }), vi.fn<AiHandler['run']>().mockResolvedValue(output));
    t.gate.peek.mockResolvedValueOnce(DAY);
    await sleeps(t);
    // The settings of this stand are one value for every key.
    const limits = vi.spyOn(t.settings, 'get').mockImplementation(() => 1 as never);
    vi.setSystemTime(NOW + AI_MAX_SLEEP_MS);

    await expect(t.processor.process(t.job(), 't')).resolves.toBe('DONE');
    expect(limits).toHaveBeenCalled();
  });

  it.each([
    ['sleeps on before any release', '0', 1],
    ['asks the gate after one', '3', 2],
  ])('a job of an older worker %s', async (_name, epoch, peeks) => {
    const t = setup(row({ priority: 5 }));
    t.gate.peek.mockResolvedValue(DAY);
    t.gate.epoch.mockResolvedValue(epoch);
    await sleeps(t);
    const { requestId, notBefore } = t.job().data;
    await t.updateData({ requestId, notBefore });

    await sleeps(t);
    expect(t.gate.peek).toHaveBeenCalledTimes(peeks);
  });

  it('sleeps on when Redis does not say whether there was a release', async () => {
    const t = setup(row({ priority: 5 }));
    t.gate.peek.mockResolvedValue(DAY);
    await sleeps(t);
    t.gate.epoch.mockResolvedValue(null);

    await sleeps(t);
    expect(t.gate.peek).toHaveBeenCalledTimes(1);
  });

  it('tells the author how long it waits for overloaded models, asked now or still in the line', async () => {
    const busy = new ProviderGateBusyError({ reason: 'models', retryInMs: 300_000 }, null);
    const told = (t: ReturnType<typeof setup>) => t.publish.mock.lastCall?.[2] as unknown;
    const asked = setup(row({ priority: 5 }), rejecting(busy));
    await sleeps(asked);
    expect(told(asked)).toMatchObject({ status: 'QUEUED', position: 3, etaMs: 300_000 });

    const inLine = setup(row({ priority: 5 }));
    inLine.gate.peek.mockResolvedValue(MINUTE);
    inLine.leftMs.mockResolvedValue(600_000);
    await sleeps(inLine);
    expect(told(inLine)).toMatchObject({ status: 'QUEUED', etaMs: 600_000 });
  });

  it('stores and tells the end of a second wait for models, not of the first', async () => {
    const waits = [300_000, 120_000];
    const t = setup(row({ priority: 5 }), () =>
      Promise.reject(
        new ProviderGateBusyError({ reason: 'models', retryInMs: waits.shift()! }, null),
      ),
    );
    await sleeps(t);
    expect(t.job().data.gate).toEqual({ key: null, until: NOW + 300_000 });

    vi.setSystemTime(NOW + 300_000);
    await sleeps(t);

    // The api reads it for `etaMs`.
    expect(t.job().data.gate).toEqual({ key: null, until: NOW + 420_000 });
    expect(t.publish.mock.lastCall?.[2]).toMatchObject({ status: 'QUEUED', etaMs: 120_000 });
  });

  it('keeps a wait for overloaded models through a release', async () => {
    const retryInMs = 2 * AI_MAX_SLEEP_MS;
    const busy = new ProviderGateBusyError({ reason: 'models', retryInMs }, null);
    const t = setup(row({ priority: 5 }), rejecting(busy));
    t.gate.epoch.mockResolvedValueOnce('0').mockResolvedValueOnce('0').mockResolvedValue('1');
    await sleeps(t);
    expect(t.job().data).toEqual({
      ...{
        requestId: 'request-1',
        notBefore: NOW + retryInMs,
        gate: { key: null, until: NOW + retryInMs },
      },
    });
    expect(t.promote).not.toHaveBeenCalled();
    vi.setSystemTime(NOW + AI_MAX_SLEEP_MS);

    await sleeps(t);
    expect(t.gate.peek).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['its own gate', 'embed:shared', 2],
    ['the other gate', 'chat:shared', 1],
  ])('a long sleep for the embeddings after a release of %s', async (_name, released, peeks) => {
    const t = setup(
      row({ priority: 5 }),
      rejecting(new ProviderGateBusyError(DAY, 'embed:shared')),
    );
    await sleeps(t);
    expect(t.job().data.gate).toEqual({ key: 'embed:shared', mark: '0' });
    t.gate.epoch.mockImplementation((key: string) => Promise.resolve(key === released ? '1' : '0'));
    // Changed limits of the chat say nothing about it either.
    vi.spyOn(t.settings, 'get').mockImplementation(() => 1 as never);

    await sleeps(t);

    expect(t.gate.peek).toHaveBeenCalledTimes(peeks);
  });

  it('a release of the other gate does not wake a job that is falling asleep', async () => {
    const t = setup(row({ priority: 5 }));
    t.gate.peek.mockResolvedValue(DAY);
    let embed = 0;
    t.gate.epoch.mockImplementation((key: string) =>
      Promise.resolve(key === 'chat:shared' ? '0' : String((embed += 1))),
    );
    await sleeps(t);
    expect(t.promote).not.toHaveBeenCalled();
  });

  it('a workspace key waits for its own window, and never becomes a label', async () => {
    const key = 'chat:ws:0198c1a2-0000-7000-8000-000000000001';
    const t = setup(row({ priority: 5 }), rejecting(new ProviderGateBusyError(MINUTE, key)));
    await sleeps(t);

    expect(t.gate.turnMs).not.toHaveBeenCalled();
    expect(t.job().data.gate).toEqual({ key });
    const metrics = await t.metrics.metrics();
    expect(metrics).toContain('ai_gate_delayed_total{key="chat:own",reason="minute"} 1');
    expect(metrics).not.toContain('chat:ws');
  });

  it('forgets the end of a long sleep that a release has ended', async () => {
    const t = setup(row({ priority: 5 }), vi.fn<AiHandler['run']>().mockResolvedValue(output));
    t.gate.peek.mockResolvedValueOnce(DAY).mockResolvedValueOnce(MINUTE);
    await sleeps(t);
    t.gate.epoch.mockResolvedValue('1');
    await sleeps(t);
    expect(t.job().data).toEqual({
      requestId: 'request-1',
      gate: { key: 'chat:shared', mark: '1 true' },
    });

    vi.setSystemTime(NOW + 20_000);
    await expect(t.processor.process(t.job(), 't')).resolves.toBe('DONE');
  });

  it.each([
    ['before the claim', false],
    ['during the run', true],
  ])('wakes itself when the gate was released before it slept, %s', async (_name, late) => {
    const t = setup(row({ priority: 5 }), rejecting(new ProviderGateBusyError(DAY)));
    if (!late) t.gate.peek.mockResolvedValue(DAY);
    t.gate.epoch.mockResolvedValueOnce('0').mockResolvedValueOnce('0').mockResolvedValue('1');

    await sleeps(t);

    expect(t.promote).toHaveBeenCalledTimes(1);
    expect(t.promote.mock.invocationCallOrder[0]).toBeGreaterThan(
      t.moveToDelayed.mock.invocationCallOrder[0]!,
    );
  });

  it('sleeps as ever when it cannot wake itself', async () => {
    const t = setup(row({ priority: 5 }));
    t.gate.peek.mockResolvedValue(DAY);
    t.gate.epoch.mockResolvedValueOnce('0').mockResolvedValueOnce('0').mockResolvedValue('1');
    t.promote.mockRejectedValue(new Error('Job request-1 is not in the delayed state'));

    // The last attempt: its request must not end for it.
    await sleeps(t, 1);
    expect(t.repository.fail).not.toHaveBeenCalled();
  });
});

function rejecting(error: Error): AiHandler['run'] {
  return () => Promise.reject(error);
}

function httpError(status: number): APIError {
  return APIError.generate(status, { error: {} }, undefined, new Headers());
}

describe('AiGenerateProcessor with an own provider of the workspace (UL-950)', () => {
  const aiSettings = { enabled: true, version: 'v1', rpmLimit: 7, dailyTokenBudget: null };
  const ownRow = (workspaceId = 'ws-1', id = 'request-1') =>
    row({ id, workspaceId, workspace: { aiSettings } });
  const output = {
    result: { text: 'x', sufficient: true, citations: [] },
    ...{ model: 'm', tokensIn: 1, tokensOut: 1 },
  };
  const answers = () => Promise.resolve(output as never);
  const until = NOW + AI_MAX_SLEEP_MS;

  it('asks the gate of that one, and its metrics name no workspace', async () => {
    const { processor, gate, job, metrics } = setup(ownRow(), answers);

    await expect(processor.process(job(), 't')).resolves.toBe('DONE');

    expect(gate.peek.mock.calls.map(([key]: unknown[]) => key)).toEqual(['chat:ws:ws-1:v1']);
    const text = await metrics.metrics();
    expect(text).not.toContain('ws-1');
    expect(text).toContain('key="chat:own"');
  });

  it.each([
    ['the shared gate', { key: 'chat:shared', mark: '0 true' }],
    ['resting models', { key: null }],
    ['its earlier settings', { key: 'chat:ws:ws-1:v0', mark: '0 true' }],
    ['a job of an older worker', undefined],
  ])('does not sleep on for %s', async (_what, asleepFor) => {
    const { processor, job, updateData, moveToDelayed } = setup(ownRow(), answers);
    await updateData({ requestId: 'request-1', notBefore: until, gate: asleepFor });

    await expect(processor.process(job(), 't')).resolves.toBe('DONE');
    expect(moveToDelayed).not.toHaveBeenCalled();
  });

  it('removed: a job that slept for it asks the shared gate at once', async () => {
    const { processor, gate, job, updateData } = setup(row({ workspaceId: 'ws-1' }), answers);
    const gone = { key: 'chat:ws:ws-1:v1', mark: '0 true' };
    await updateData({ requestId: 'request-1', notBefore: until, gate: gone });

    await expect(processor.process(job(), 't')).resolves.toBe('DONE');
    expect(gate.peek.mock.calls.map(([key]: unknown[]) => key)).toEqual(['chat:shared']);
  });

  it.each([
    ['its time', 'ERROR'],
    ['a cancel', 'CANCELLED'],
  ])('gives the slot back after %s, whatever hangs in the run', async (how, outcome) => {
    let runs = 0;
    const t = setup(ownRow(), () => {
      runs += 1;
      return runs === 1 ? new Promise(() => undefined) : answers();
    });
    await t.processor.onApplicationBootstrap();
    const stuck = t.processor.process(t.job(), 't');
    await vi.advanceTimersByTimeAsync(0);
    if (how === 'a cancel') t.cancel.send('request-1');
    else await vi.advanceTimersByTimeAsync(AI_GENERATION_TIMEOUT_MS);

    await vi.advanceTimersByTimeAsync(AI_ABORT_GRACE_MS);

    await expect(stuck).resolves.toBe(outcome);
    // Nobody knows what it spent.
    expect(t.budget.calls[0]).toBe('keep request-1');
    await expect(t.processor.process(t.job(), 't')).resolves.toBe('DONE');
  });

  it('waits a little for a run that was stopped: it knows what it has spent', async () => {
    const cause = new APIUserAbortError();
    const t = setup(
      ownRow(),
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            setTimeout(() => {
              reject(new AiTokensSpentError('m', 5, 6, { cause }));
            }, AI_ABORT_GRACE_MS - 1);
          });
        }),
    );
    const run = t.processor.process(t.job(), 't');
    await vi.advanceTimersByTimeAsync(AI_GENERATION_TIMEOUT_MS + AI_ABORT_GRACE_MS);

    await expect(run).resolves.toBe('ERROR');
    expect(t.repository.fail.mock.calls[0]).toEqual([
      'request-1',
      'RUNNING',
      'ai.provider_timeout',
      { model: 'm', tokensIn: 5, tokensOut: 6 },
    ]);
  });

  it('has the request counted for who answers it, with what its earlier runs spent', async () => {
    const request = { ...ownRow(), tokensIn: 30, tokensOut: 4 };
    const t = setup(request, async ({ countIn }) => {
      await countIn(null);
      return output;
    });

    await expect(t.processor.process(t.job(), 't')).resolves.toBe('DONE');

    expect(t.budget.moved).toEqual([
      expect.objectContaining({ id: 'request-1', workspaceId: 'ws-1', spent: 34 }),
    ]);
    expect(t.budget.moved[0]!.own).toBeUndefined();
  });

  it.each([
    ['has ended', false, false],
    ['ends while that is looked up', true, true],
  ])('counts nothing for a request that %s', async (_what, running, cancels) => {
    const t = setup(ownRow(), async ({ countIn }) => {
      await countIn(null);
      return output;
    });
    await t.processor.onApplicationBootstrap();
    t.repository.isRunning.mockImplementation(() => {
      if (cancels) t.cancel.send('request-1');
      return Promise.resolve(running);
    });
    t.repository.findSpent.mockResolvedValue({ status: 'CANCELLED', tokensIn: 0, tokensOut: 0 });

    await expect(t.processor.process(t.job(), 't')).resolves.toBe(
      cancels ? 'CANCELLED' : 'SKIPPED',
    );

    expect(t.repository.isRunning).toHaveBeenCalledWith('request-1', new Date(NOW));
    expect(t.budget.moved).toEqual([]);
    expect(t.budget.calls).toContain('settle request-1 0');
  });

  it('sends no piece of an answer that comes after a cancel', async () => {
    const t = setup(ownRow(), ({ emitDelta }) => {
      emitDelta('before');
      setTimeout(() => {
        emitDelta('after');
      }, 2 * AI_DELTA_INTERVAL_MS);
      return new Promise(() => undefined);
    });
    await t.processor.onApplicationBootstrap();
    const run = t.processor.process(t.job(), 't');
    await vi.advanceTimersByTimeAsync(0);
    t.cancel.send('request-1');
    await vi.advanceTimersByTimeAsync(AI_ABORT_GRACE_MS);
    await expect(run).resolves.toBe('CANCELLED');

    const pieces = t.publish.mock.calls.filter(([, event]: unknown[]) => event === 'ai:delta');
    expect(pieces.map(([, , piece]: unknown[]) => piece)).toEqual([
      { requestId: 'request-1', index: 0, text: 'before' },
    ]);
  });

  describe('chosen after the job was let in for the shared one', () => {
    const OWN = { dailyTokenBudget: null };
    /** As many runs of other workspaces as there are slots, each of which hangs. */
    const withFullSlots = async () => {
      const t = setup(row({ workspaceId: 'ws-1' }), async ({ request, countIn }) => {
        await countIn(OWN);
        return request.workspaceId === 'ws-1' ? output : new Promise(() => undefined);
      });
      const others = ['ws-2', 'ws-3'].map((workspaceId) => {
        t.repository.find.mockResolvedValueOnce(row({ id: workspaceId, workspaceId }));
        return t.processor.process(t.job(), 't');
      });
      await vi.advanceTimersByTimeAsync(0);
      t.budget.moved.length = 0;
      return { t, others };
    };

    it('takes a slot, or sleeps without a call, a move or an attempt', async () => {
      const { t, others } = await withFullSlots();

      await expect(t.processor.process(t.job(1), 't')).rejects.toBeInstanceOf(DelayedError);

      expect(t.moveToDelayed).toHaveBeenLastCalledWith(NOW + OWN_SLOT_WAIT_MS, 't');
      expect(t.repository.putBack).toHaveBeenCalledExactlyOnceWith(
        ...['request-1', null, expect.objectContaining({ tokensIn: 0, tokensOut: 0 })],
      );
      expect(t.publish.mock.lastCall?.[2]).toMatchObject({ status: 'QUEUED', position: 3 });
      expect(t.repository.fail).not.toHaveBeenCalled();
      expect(t.budget.moved).toEqual([]);

      await vi.advanceTimersByTimeAsync(AI_GENERATION_TIMEOUT_MS + AI_ABORT_GRACE_MS);
      await Promise.all(others);
      await expect(t.processor.process(t.job(1), 't')).resolves.toBe('DONE');
    });

    it('takes one slot however often it chooses, and gives it back', async () => {
      const t = setup(row({ workspaceId: 'ws-1' }), async ({ countIn }) => {
        await countIn(OWN);
        await countIn(null);
        await countIn(OWN);
        return output;
      });
      for (let run = 0; run < 3; run += 1) {
        await expect(t.processor.process(t.job(), 't')).resolves.toBe('DONE');
      }
    });

    it('takes none once its run was left behind', async () => {
      let late: Promise<unknown> | undefined;
      let runs = 0;
      const t = setup(row({ workspaceId: 'ws-1' }), ({ countIn }) => {
        runs += 1;
        if (runs > 1) return countIn(OWN).then(() => output);
        return new Promise(() => {
          setTimeout(
            () => {
              late = countIn(OWN).catch((error: unknown) => error);
            },
            AI_GENERATION_TIMEOUT_MS + 2 * AI_ABORT_GRACE_MS,
          );
        });
      });
      const stuck = t.processor.process(t.job(), 't');
      await vi.advanceTimersByTimeAsync(AI_GENERATION_TIMEOUT_MS + 2 * AI_ABORT_GRACE_MS);
      await expect(stuck).resolves.toBe('ERROR');
      expect(await late).toBeInstanceOf(Error);
      expect(t.budget.moved).toEqual([]);

      await expect(t.processor.process(t.job(), 't')).resolves.toBe('DONE');
    });
  });

  it('ends a request whose new day is full, with its code and no second attempt', async () => {
    const t = setup(ownRow(), async ({ countIn }) => {
      await countIn(null);
      return output;
    });
    const until = { retryAfterMs: 1, resetAt: 1 };
    t.budget.moveDecision = { allowed: false, spent: 'USER', limit: 'REQUESTS', ...until };
    t.repository.findSpent.mockResolvedValue({ status: 'ERROR', tokensIn: 0, tokensOut: 0 });

    await expect(t.processor.process(t.job(0), 't')).resolves.toBe('ERROR');

    expect(t.repository.fail.mock.calls[0]).toContain('ai.daily_requests_exhausted');
    // The place it had is given back.
    expect(t.budget.calls).toEqual(['settle request-1 0']);
  });

  it('tries again when nobody can say whether the new day has room', async () => {
    const t = setup(ownRow(), async ({ countIn }) => {
      await countIn(null);
      return output;
    });
    t.budget.moveDecision = new AiTokenBudgetUnavailableError();

    await expect(t.processor.process(t.job(0), 't')).rejects.toThrow('retrying');
    expect(t.repository.requeue).toHaveBeenCalledOnce();
  });

  const DAY = { reason: 'day', retryInMs: 40_000_000 } as const;
  it.each([
    [
      'gets one while its job goes to sleep',
      row({ workspaceId: 'ws-1' }),
      aiSettings,
      'chat:shared',
    ],
    ['loses it during the run', ownRow(), null, 'chat:ws:ws-1:v1'],
    ['saves it anew during the run', ownRow(), { ...aiSettings, version: 'v2' }, 'chat:ws:ws-1:v1'],
  ])('wakes the job of a workspace that %s', async (_what, request, now, key) => {
    const t = setup(request, () => Promise.reject(new ProviderGateBusyError(DAY, key)));
    t.repository.findOwnProvider.mockResolvedValue(now);

    await expect(t.processor.process(t.job(), 't')).rejects.toBeInstanceOf(DelayedError);

    expect(t.promote).toHaveBeenCalledTimes(1);
    expect(t.repository.findOwnProvider.mock.invocationCallOrder[0]).toBeGreaterThan(
      t.moveToDelayed.mock.invocationCallOrder[0]!,
    );
  });

  it.each([
    ['the provider is the same', 'chat:ws:ws-1:v1', () => Promise.resolve(aiSettings)],
    ['it waits for the embeddings', 'embed:shared', () => Promise.resolve(null)],
    ['nobody can say', 'chat:ws:ws-1:v1', () => Promise.reject(new Error('down'))],
  ])('lets the job sleep when %s', async (_what, key, now) => {
    const t = setup(ownRow(), () => Promise.reject(new ProviderGateBusyError(DAY, key)));
    t.repository.findOwnProvider.mockImplementation(now);

    await expect(t.processor.process(t.job(1), 't')).rejects.toBeInstanceOf(DelayedError);

    expect(t.promote).not.toHaveBeenCalled();
    expect(t.repository.fail).not.toHaveBeenCalled();
  });

  it('runs one request of a workspace and two in all; the others wait and spend nothing', async () => {
    const release: (() => void)[] = [];
    const { processor, repository, job, moveToDelayed } = setup(
      ownRow(),
      () =>
        new Promise((resolve) => {
          release.push(() => {
            resolve(output);
          });
        }),
    );
    const start = (workspaceId: string) => {
      repository.find.mockResolvedValueOnce(ownRow(workspaceId, `request-${workspaceId}`));
      return processor.process(job(), 't');
    };
    const first = start('ws-1');
    await vi.waitFor(() => {
      expect(release).toHaveLength(1);
    });
    await expect(start('ws-1')).rejects.toBeInstanceOf(DelayedError);
    const second = start('ws-2');
    await vi.waitFor(() => {
      expect(release).toHaveLength(2);
    });
    await expect(start('ws-3')).rejects.toBeInstanceOf(DelayedError);

    expect(moveToDelayed).toHaveBeenCalledTimes(2);
    expect(repository.claim).toHaveBeenCalledTimes(2);
    for (const end of release) end();
    await expect(Promise.all([first, second])).resolves.toEqual(['DONE', 'DONE']);
    const third = start('ws-3');
    await vi.waitFor(() => {
      expect(release).toHaveLength(3);
    });
    release[2]!();
    await expect(third).resolves.toBe('DONE');
  });

  it.each([
    ['off', new AiDisabledError(), 'ai.disabled'],
    ['unreadable', new AiSwitchUnknownError(), null],
  ])('the last look finds the switch %s', async (_what, error, code) => {
    const { processor, repository, job } = setup(ownRow(), () => Promise.reject(error));

    const run = processor.process(job(1), 't');

    if (code === null) {
      await expect(run).rejects.toBeInstanceOf(DelayedError);
      expect(repository.putBack).toHaveBeenCalledOnce();
      expect(repository.fail).not.toHaveBeenCalled();
    } else {
      await expect(run).resolves.toBe('ERROR');
      expect(repository.fail.mock.calls[0]).toContain(code);
    }
  });
});

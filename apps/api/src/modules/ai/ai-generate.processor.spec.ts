// UL-539: what the processor does when the provider gate is closed. The whole path on a real
// queue and database is test/integration/ai-provider-gate.int-spec.ts.
import { Logger } from '@nestjs/common';
import { DelayedError, type Job } from 'bullmq';
import { APIError } from 'openai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import type { AiCancelBus } from './ai-cancel.bus.js';
import { AiGenerateProcessor } from './ai-generate.processor.js';
import { AiRunLostError } from './ai-errors.js';
import { AiTokensSpentError } from './ai-failure.js';
import type { AiHandler } from './ai-handler.js';
import {
  AI_GENERATION_TIMEOUT_MS,
  AI_QUEUE_MAX_WAIT_MS,
  type AiGenerateJob,
} from './ai-priority.js';
import type { AiRequestRow, AiRequestsRepository } from './ai-requests.repository.js';
import type { AiScopeAccess } from './ai-scope-access.js';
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
    ...overrides,
  } as AiRequestRow;
}

function setup(request: AiRequestRow, run: AiHandler['run'] = () => new Promise(() => undefined)) {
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
  };
  const gate = {
    peek: vi.fn().mockResolvedValue({ allowed: true }),
    estimateWaitMs: vi.fn().mockResolvedValue(60_000),
  };
  const publish = vi.fn();
  const canStillRead = vi.fn().mockResolvedValue(true);
  const metrics = new MetricsService();
  const cancel: { send: (requestId: string) => void } = { send: () => undefined };
  const cancelBus = {
    listen: (onCancel: (requestId: string) => void) => {
      cancel.send = onCancel;
      return Promise.resolve();
    },
  };
  const processor = new AiGenerateProcessor(
    repository as unknown as AiRequestsRepository,
    { canStillRead } as unknown as AiScopeAccess,
    { publish } as unknown as RealtimePublisher,
    cancelBus as unknown as AiCancelBus,
    [{ kind: 'CATCHUP', run }],
    gate as unknown as ProviderGate,
    metrics,
  );
  const moveToDelayed = vi.fn().mockResolvedValue(undefined);
  const job = (attemptsMade = 0) =>
    ({
      data: { requestId: request.id },
      attemptsMade,
      opts: { attempts: 2 },
      moveToDelayed,
    }) as unknown as Job<AiGenerateJob>;
  return {
    processor,
    repository,
    gate,
    publish,
    moveToDelayed,
    job,
    metrics,
    cancel,
    canStillRead,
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

  it('wakes an interactive request at its queue limit, a background one at the reset', async () => {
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
    expect(background.moveToDelayed).toHaveBeenCalledWith(NOW + 40_000_000, 't');
  });

  it('wakes at the queue limit however late or slow the delay is', async () => {
    const day = { allowed: false, reason: 'day', retryInMs: 40_000_000 };
    for (const leftMs of [60_000, 200]) {
      const limit = NOW + leftMs;
      const { processor, gate, repository, moveToDelayed, job } = setup(
        row({ createdAt: new Date(limit - AI_QUEUE_MAX_WAIT_MS) }),
      );
      vi.setSystemTime(NOW);
      gate.peek.mockResolvedValue(day);
      repository.queuePosition.mockImplementation(() => {
        vi.setSystemTime(NOW + 2_000);
        return Promise.resolve(3);
      });

      await expect(processor.process(job(), 't')).rejects.toBeInstanceOf(DelayedError);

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
    const { processor, repository, job, canStillRead } = setup(row(), async ({ confirmAccess }) => {
      await confirmAccess();
      return output;
    });
    await expect(processor.process(job())).resolves.toBe('DONE');

    canStillRead.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(processor.process(job())).resolves.toBe('ERROR');
    expect(repository.fail).toHaveBeenCalledWith('request-1', 'RUNNING', 'ai.generation_failed', {
      model: null,
      tokensIn: 0,
      tokensOut: 0,
    });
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

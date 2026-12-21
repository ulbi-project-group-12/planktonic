// UL-539: what the processor does when the provider gate is closed. The whole path on a real
// queue and database is test/integration/ai-provider-gate.int-spec.ts.
import { Logger } from '@nestjs/common';
import { DelayedError, type Job } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import type { AiCancelBus } from './ai-cancel.bus.js';
import { AiGenerateProcessor } from './ai-generate.processor.js';
import type { AiHandler } from './ai-handler.js';
import { AI_QUEUE_MAX_WAIT_MS, type AiGenerateJob } from './ai-priority.js';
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
    putBack: vi.fn().mockResolvedValue(true),
    fail: vi.fn().mockResolvedValue(true),
    queuePosition: vi.fn().mockResolvedValue(3),
  };
  const gate = {
    peek: vi.fn().mockResolvedValue({ allowed: true }),
    estimateWaitMs: vi.fn().mockResolvedValue(60_000),
  };
  const publish = vi.fn();
  const metrics = new MetricsService();
  const processor = new AiGenerateProcessor(
    repository as unknown as AiRequestsRepository,
    { canStillRead: () => Promise.resolve(true) } as unknown as AiScopeAccess,
    { publish } as unknown as RealtimePublisher,
    {} as AiCancelBus,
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
  return { processor, repository, gate, publish, moveToDelayed, job, metrics };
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

  it('puts a claimed request back as it was when the call is refused', async () => {
    const { processor, repository, moveToDelayed, job } = setup(row(), () =>
      Promise.reject(new ProviderGateBusyError({ reason: 'cooldown', retryInMs: 2000 })),
    );

    // The second attempt, the last one: waiting still ends nothing.
    await expect(processor.process(job(1), 'token')).rejects.toBeInstanceOf(DelayedError);

    expect(repository.putBack).toHaveBeenCalledWith('request-1', null);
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
});

// UL-847: which job state leads to which repair, with fakes. The same on a real queue and database
// is test/integration/ai-request-sweep.int-spec.ts.
import { Logger } from '@nestjs/common';
import { ErrorCode, type Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../../../core/metrics/metrics.service.js';
import type { RealtimePublisher } from '../../../core/realtime/realtime-publisher.js';
import { AI_GENERATION_TIMEOUT_MS, type AiGenerateJob } from '../ai-priority.js';
import type { AiRequestsRepository, OpenAiRequest } from '../ai-requests.repository.js';
import { AiTokenBudgetStub } from '../ai-token-budget.testing.js';
import {
  AI_REQUEST_SWEEP_GRACE_MS,
  AI_REQUEST_SWEEP_MAX_ROWS,
  AI_REQUEST_SWEEP_PAGE,
  AI_REQUEST_SWEEP_RESCHEDULE_MS,
  AiRequestSweepProcessor,
} from './ai-request-sweep.processor.js';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const NOTHING = { requeued: 0, failed_queued: 0, failed_running: 0 };

const row = (id: string): OpenAiRequest => ({
  id,
  userId: 'user-1',
  createdAt: new Date(NOW - 3_600_000),
  startedAt: new Date(NOW - 3_000_000),
});

/** One old request `r` in `status`, its job in `state`, or no job at all in Redis. */
function setup(
  status: 'QUEUED' | 'RUNNING',
  state: string,
  { repairs = 0, inRedis = true }: { repairs?: number; inRedis?: boolean } = {},
) {
  const repository = {
    listOpenBefore: vi.fn<AiRequestsRepository['listOpenBefore']>((wanted) =>
      Promise.resolve(wanted === status ? [row('r')] : []),
    ),
    find: vi.fn().mockResolvedValue({ ...row('r'), status, priority: 10 }),
    failSeen: vi.fn().mockResolvedValue(true),
    findSpent: vi.fn().mockResolvedValue({ status: 'ERROR', tokensIn: 10, tokensOut: 5 }),
  };
  const job = {
    data: { requestId: 'r' },
    progress: repairs,
    updateData: vi.fn().mockResolvedValue(undefined),
    updateProgress: vi.fn().mockResolvedValue(undefined),
    retry: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn(),
  };
  const jobs = {
    getJobState: vi.fn().mockResolvedValue(state),
    getJob: vi.fn().mockResolvedValue(inRedis ? job : undefined),
    add: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn(),
  };
  const upsertJobScheduler = vi.fn().mockResolvedValue(undefined);
  const publish = vi.fn();
  const metrics = new MetricsService();
  const budget = new AiTokenBudgetStub();
  const processor = new AiRequestSweepProcessor(
    repository as unknown as AiRequestsRepository,
    { publish } as unknown as RealtimePublisher,
    metrics,
    jobs as unknown as Queue<AiGenerateJob>,
    { upsertJobScheduler } as unknown as Queue,
    budget,
  );
  const expectUntouched = () => {
    const { updateData, updateProgress, retry, remove } = job;
    for (const change of [jobs.add, jobs.remove, updateData, updateProgress, retry, remove]) {
      expect(change).not.toHaveBeenCalled();
    }
    expect(repository.failSeen).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(budget.calls).toEqual([]);
  };
  return {
    processor,
    repository,
    job,
    jobs,
    publish,
    metrics,
    upsertJobScheduler,
    budget,
    expectUntouched,
  };
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('AiRequestSweepProcessor', () => {
  it('asks for rows past the grace, and for runs past the longest one', async () => {
    const { processor, repository } = setup('QUEUED', 'active');
    await processor.process();
    const grace = NOW - AI_REQUEST_SWEEP_GRACE_MS;
    expect(repository.listOpenBefore.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ['QUEUED', new Date(grace)],
      ['RUNNING', new Date(grace - AI_GENERATION_TIMEOUT_MS)],
    ]);
  });

  it.each(['QUEUED', 'RUNNING'] as const)(
    'leaves a %s request with a live job alone, however old',
    async (status) => {
      for (const state of ['active', 'waiting', 'prioritized', 'delayed', 'waiting-children']) {
        const { processor, expectUntouched } = setup(status, state);
        await expect(processor.process()).resolves.toEqual(NOTHING);
        expectUntouched();
      }
    },
  );

  it.each(['failed', 'completed'])('puts a %s job of a QUEUED request back', async (state) => {
    const { processor, job, jobs, publish, metrics } = setup('QUEUED', state, { repairs: 1 });

    await expect(processor.process()).resolves.toEqual({ ...NOTHING, requeued: 1 });

    expect(job.updateProgress).toHaveBeenCalledExactlyOnceWith(2);
    // The job may run already, and its data is its own by then.
    expect(job.updateData).not.toHaveBeenCalled();
    expect(job.retry).toHaveBeenCalledExactlyOnceWith(state, {
      resetAttemptsMade: true,
      resetAttemptsStarted: true,
    });
    expect(job.retry.mock.invocationCallOrder[0]).toBeLessThan(
      job.updateProgress.mock.invocationCallOrder[0]!,
    );
    expect(jobs.add).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(await metrics.metrics()).toContain('ai_requests_swept_total{outcome="requeued"} 1');
  });

  it('adds a vanished job under the same id with the stored priority', async () => {
    const { processor, jobs } = setup('QUEUED', 'unknown', { inRedis: false });
    await expect(processor.process()).resolves.toEqual({ ...NOTHING, requeued: 1 });
    expect(jobs.add).toHaveBeenCalledExactlyOnceWith(
      'generate',
      { requestId: 'r' },
      expect.objectContaining({ jobId: 'r', priority: 10, attempts: 2 }),
    );
  });

  it('fails a request whose job data is left in no list, unless it was queued meanwhile', async () => {
    const orphan = setup('QUEUED', 'unknown');
    await expect(orphan.processor.process()).resolves.toEqual({ ...NOTHING, failed_queued: 1 });

    const queued = setup('QUEUED', 'unknown');
    queued.jobs.getJobState.mockResolvedValueOnce('unknown').mockResolvedValue('delayed');
    await expect(queued.processor.process()).resolves.toEqual(NOTHING);
    queued.expectUntouched();
  });

  it('ends a request whose job failed again after two repairs, and tells the author', async () => {
    const { processor, repository, job, publish } = setup('QUEUED', 'failed', { repairs: 2 });

    await expect(processor.process()).resolves.toEqual({ ...NOTHING, failed_queued: 1 });

    expect(repository.failSeen).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'r', startedAt: row('r').startedAt }),
      'QUEUED',
      'ai.generation_failed',
    );
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      'user:user-1',
      'ai:status',
      expect.objectContaining({ requestId: 'r', status: 'ERROR' }),
    );
    expect(job.retry).not.toHaveBeenCalled();
  });

  it('does not end a request at the cap when another sweep has just put its job back', async () => {
    for (const now of ['prioritized', 'completed', 'unknown']) {
      const { processor, jobs, expectUntouched } = setup('QUEUED', 'failed', { repairs: 2 });
      jobs.getJobState.mockResolvedValueOnce('failed').mockResolvedValue(now);
      await expect(processor.process()).resolves.toEqual(NOTHING);
      expectUntouched();
    }
  });

  it('counts a repair whose job was gone before its number was written', async () => {
    const gone = Object.assign(new Error('Missing key'), { code: ErrorCode.JobNotExist });
    const { processor, repository, job } = setup('QUEUED', 'failed');
    job.updateProgress.mockRejectedValue(gone);
    await expect(processor.process()).resolves.toEqual({ ...NOTHING, requeued: 1 });
    expect(repository.failSeen).not.toHaveBeenCalled();

    job.updateProgress.mockRejectedValue(new Error('redis is away'));
    await expect(processor.process()).rejects.toThrow('redis is away');
  });

  it.each(['failed', 'completed', 'unknown'])(
    'ends a RUNNING request whose job is %s and does not queue it again',
    async (state) => {
      const { processor, repository, job, jobs, publish } = setup('RUNNING', state);
      await expect(processor.process()).resolves.toEqual({ ...NOTHING, failed_running: 1 });
      expect(repository.failSeen).toHaveBeenCalledExactlyOnceWith(
        row('r'),
        'RUNNING',
        'ai.generation_failed',
      );
      expect(publish).toHaveBeenCalledOnce();
      expect(jobs.add).not.toHaveBeenCalled();
      expect(job.retry).not.toHaveBeenCalled();
    },
  );

  it('publishes nothing when the row moved before it could be failed', async () => {
    const { processor, repository, publish } = setup('RUNNING', 'failed');
    repository.failSeen.mockResolvedValue(false);
    await expect(processor.process()).resolves.toEqual(NOTHING);
    expect(publish).not.toHaveBeenCalled();
  });

  it('skips a request that was cancelled or deleted since the list was read', async () => {
    for (const now of [{ ...row('r'), status: 'CANCELLED' }, null]) {
      const { processor, repository, expectUntouched } = setup('QUEUED', 'failed');
      repository.find.mockResolvedValue(now);
      await expect(processor.process()).resolves.toEqual(NOTHING);
      expectUntouched();
    }
  });

  it('never removes a job, and skips one that someone else moved or removed first', async () => {
    for (const code of [ErrorCode.JobNotInState, ErrorCode.JobNotExist]) {
      const { processor, repository, job, jobs } = setup('QUEUED', 'failed');
      job.retry.mockRejectedValue(Object.assign(new Error('moved'), { code }));
      await expect(processor.process()).resolves.toEqual(NOTHING);
      expect(job.updateProgress).not.toHaveBeenCalled();
      expect(job.remove).not.toHaveBeenCalled();
      expect(jobs.remove).not.toHaveBeenCalled();
      expect(jobs.add).not.toHaveBeenCalled();
      expect(repository.failSeen).not.toHaveBeenCalled();
    }
  });

  it('ends the tick and changes no row when Redis does not answer', async () => {
    const down = Object.assign(new Error('redis is away'), { code: 'ECONNREFUSED' });
    const cases = [setup('QUEUED', 'failed'), setup('RUNNING', 'failed')];
    for (const { jobs } of cases) jobs.getJobState.mockRejectedValue(down);
    const retry = setup('QUEUED', 'failed');
    retry.job.retry.mockRejectedValue(down);
    const add = setup('QUEUED', 'unknown', { inRedis: false });
    add.jobs.add.mockRejectedValue(down);

    for (const { processor, repository, publish } of [...cases, retry, add]) {
      await expect(processor.process()).rejects.toThrow('redis is away');
      expect(repository.failSeen).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    }
  });

  it('reads every page, so a lost request behind many delayed ones is reached', async () => {
    const { processor, repository, jobs } = setup('QUEUED', 'delayed', { inRedis: false });
    const rows = Array.from({ length: AI_REQUEST_SWEEP_PAGE + 1 }, (_, i) => row(`r${String(i)}`));
    repository.listOpenBefore.mockImplementation((status, _before, take, after) => {
      const from = after ? rows.findIndex(({ id }) => id === after.id) + 1 : 0;
      return Promise.resolve(status === 'QUEUED' ? rows.slice(from, from + take) : []);
    });
    const last = rows.at(-1)!.id;
    jobs.getJobState.mockImplementation((id) =>
      Promise.resolve(id === last ? 'unknown' : 'delayed'),
    );

    await expect(processor.process()).resolves.toEqual({ ...NOTHING, requeued: 1 });
    expect(jobs.add).toHaveBeenCalledExactlyOnceWith(
      'generate',
      { requestId: last },
      expect.anything(),
    );
  });

  it('stops at the cap of one tick and says so', async () => {
    const { processor, repository, jobs } = setup('QUEUED', 'delayed');
    const page = Array.from({ length: AI_REQUEST_SWEEP_PAGE }, () => row('r'));
    repository.listOpenBefore.mockImplementation((status) =>
      Promise.resolve(status === 'QUEUED' ? page : []),
    );
    await processor.process();
    expect(jobs.getJobState).toHaveBeenCalledTimes(AI_REQUEST_SWEEP_MAX_ROWS);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('10000'));
  });

  it('goes on after its cap in the next tick, then starts from the oldest again', async () => {
    const { processor, repository, jobs } = setup('QUEUED', 'delayed', { inRedis: false });
    const rows = Array.from({ length: AI_REQUEST_SWEEP_MAX_ROWS + 1 }, (_, i) =>
      row(`r${String(i)}`),
    );
    const index = new Map(rows.map(({ id }, i) => [id, i]));
    repository.listOpenBefore.mockImplementation((status, _before, take, after) => {
      const from = after ? index.get(after.id)! + 1 : 0;
      return Promise.resolve(status === 'QUEUED' ? rows.slice(from, from + take) : []);
    });
    const last = rows.at(-1)!.id;
    jobs.getJobState.mockImplementation((id) =>
      Promise.resolve(id === last ? 'unknown' : 'delayed'),
    );

    await expect(processor.process()).resolves.toEqual(NOTHING);
    await expect(processor.process()).resolves.toEqual({ ...NOTHING, requeued: 1 });
    jobs.getJobState.mockClear();
    await processor.process();
    expect(jobs.getJobState).toHaveBeenNthCalledWith(1, 'r0');
  });

  it('schedules itself every minute and registers the scheduler again until it stops', () => {
    const { processor, upsertJobScheduler } = setup('QUEUED', 'active');
    processor.onApplicationBootstrap();
    expect(upsertJobScheduler).toHaveBeenCalledExactlyOnceWith(
      'ai-request-sweep',
      { every: 60_000 },
      { name: 'sweep' },
    );
    vi.advanceTimersByTime(AI_REQUEST_SWEEP_RESCHEDULE_MS);
    expect(upsertJobScheduler).toHaveBeenCalledTimes(2);
    processor.onModuleDestroy();
    vi.advanceTimersByTime(AI_REQUEST_SWEEP_RESCHEDULE_MS);
    expect(upsertJobScheduler).toHaveBeenCalledTimes(2);
  });
});

describe('AiRequestSweepProcessor and the token budget (UL-386)', () => {
  it('settles a request it ended in the queue', async () => {
    const { processor, budget } = setup('QUEUED', 'failed', { repairs: 2 });
    await expect(processor.process()).resolves.toEqual({ ...NOTHING, failed_queued: 1 });
    expect(budget.calls).toEqual(['settle r 15']);
  });

  it('leaves the reservation of a RUNNING one, whose run may have paid for a call', async () => {
    const { processor, budget } = setup('RUNNING', 'failed');
    await expect(processor.process()).resolves.toEqual({ ...NOTHING, failed_running: 1 });
    expect(budget.calls).toEqual([]);
  });

  it('settles nothing when someone else moved the row first', async () => {
    const { processor, repository, budget } = setup('QUEUED', 'failed', { repairs: 2 });
    repository.failSeen.mockResolvedValue(false);
    await processor.process();
    expect(budget.calls).toEqual([]);
  });
});

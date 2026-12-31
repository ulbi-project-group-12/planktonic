import { Logger } from '@nestjs/common';
import { DelayedError, ErrorCode, type Job } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VoiceRevocationRepository } from './voice-revocation.repository.js';
import { VOICE_WATCH_EXPIRED_MS, type VoiceRevocationService } from './voice-revocation.service.js';
import {
  VOICE_ACCESS_RECOVERY_EVERY_MS,
  VOICE_ACCESS_RECOVERY_GRACE_MS,
  VOICE_ACCESS_RECOVERY_JOB,
  VOICE_ACCESS_RECOVERY_MAX_ROWS,
  VOICE_ACCESS_RECOVERY_PAGE,
  VOICE_ACCESS_RECOVERY_RESCHEDULE_MS,
  VOICE_ACCESS_RECOVERY_SCHEDULER_ID,
  VOICE_WATCH_EVERY_MS,
  VOICE_WATCH_LATER_EVERY_MS,
  VoiceRevocationProcessor,
} from './voice-revocation.processor.js';

const REV_ID = '0193a4f2-7c1d-7b3e-8f00-0000000000d1';
const JOB_ID = '0193a4f2-7c1d-7b3e-8f00-0000000000e1';

function job(name: string, data: unknown, attemptsMade = 0): Job {
  return { id: JOB_ID, name, data, attemptsMade } as unknown as Job;
}

function setup() {
  const service = { enabled: true, execute: vi.fn().mockResolvedValue('completed') };
  const repository = { listPendingBefore: vi.fn().mockResolvedValue([]) };
  const queue = {
    getJobState: vi.fn().mockResolvedValue('waiting'),
    getJob: vi.fn(),
    add: vi.fn().mockResolvedValue(undefined),
    upsertJobScheduler: vi.fn().mockResolvedValue(undefined),
  };
  const processor = new VoiceRevocationProcessor(
    service as unknown as VoiceRevocationService,
    repository as unknown as VoiceRevocationRepository,
    queue as never,
  );
  return { processor, service, repository, queue };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('VoiceRevocationProcessor.process (UL-767)', () => {
  it('runs few jobs at once, so a hanging LiveKit leaves the database pool to other queues', () => {
    // The metadata key of @nestjs/bullmq's @Processor worker options.
    expect(Reflect.getMetadata('bullmq:worker_metadata', VoiceRevocationProcessor)).toMatchObject({
      concurrency: 3,
    });
  });

  it('executes a revoke job by revocationId', async () => {
    const { processor, service } = setup();
    await processor.process(job('revoke', { revocationId: REV_ID }, 2));
    expect(service.execute).toHaveBeenCalledExactlyOnceWith(REV_ID, undefined);
  });

  it('a job for one more look never watches: it is neither postponed nor changed (UL-1098)', async () => {
    const { processor, service } = setup();
    service.execute.mockResolvedValue({ began: 1, since: 1, seen: null });
    const updateData = vi.fn();
    const moveToDelayed = vi.fn();
    const once = Object.assign(job('revoke', { revocationId: REV_ID, once: true }), {
      updateData,
      moveToDelayed,
    });
    await expect(processor.process(once, 'lock-token')).resolves.toBe('watching');
    expect(service.execute).toHaveBeenCalledExactlyOnceWith(REV_ID, undefined);
    expect(updateData).not.toHaveBeenCalled();
    expect(moveToDelayed).not.toHaveBeenCalled();
  });

  it('postpones a watched revocation, an attempt not spent, and keeps what the looks have seen (UL-1098)', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { processor, service } = setup();
    const watch = { began: 1_000_000, since: 1_000_000, seen: 'PA_1' };
    service.execute.mockResolvedValue(watch);
    const updateData = vi.fn().mockResolvedValue(undefined);
    const moveToDelayed = vi.fn().mockResolvedValue(undefined);
    const run = (data: unknown) =>
      processor.process(
        Object.assign(job('revoke', data), { updateData, moveToDelayed }),
        'lock-token',
      );

    await expect(run({ revocationId: REV_ID })).rejects.toBeInstanceOf(DelayedError);
    const data = { revocationId: REV_ID, watch };
    expect(updateData).toHaveBeenCalledExactlyOnceWith(data);
    expect(updateData.mock.invocationCallOrder[0]!).toBeLessThan(
      moveToDelayed.mock.invocationCallOrder[0]!,
    );
    expect(moveToDelayed).toHaveBeenLastCalledWith(1_000_000 + VOICE_WATCH_EVERY_MS, 'lock-token');

    // Later, when every token from before the watch has expired, less often.
    vi.setSystemTime(1_000_000 + VOICE_WATCH_EXPIRED_MS - 1);
    await expect(run(data)).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenLastCalledWith(Date.now() + VOICE_WATCH_EVERY_MS, 'lock-token');
    vi.setSystemTime(1_000_000 + VOICE_WATCH_EXPIRED_MS);
    await expect(run(data)).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenLastCalledWith(
      Date.now() + VOICE_WATCH_LATER_EVERY_MS,
      'lock-token',
    );

    const changed = { began: 1_000_000, since: 1_000_001, seen: null };
    service.execute.mockResolvedValue(changed);
    await expect(run(data)).rejects.toBeInstanceOf(DelayedError);
    expect(service.execute).toHaveBeenLastCalledWith(REV_ID, watch);
    expect(updateData).toHaveBeenLastCalledWith({ revocationId: REV_ID, watch: changed });
    await expect(run({ revocationId: REV_ID, watch: changed })).rejects.toBeInstanceOf(
      DelayedError,
    );
    expect(service.execute).toHaveBeenLastCalledWith(REV_ID, changed);
  });

  it('runs recovery for the sweep job name and ignores unknown job names', async () => {
    const { processor, service, repository } = setup();
    const spy = vi
      .spyOn(processor, 'recover')
      .mockResolvedValue({ examined: 0, retried: 0, added: 0 });
    await processor.process(job(VOICE_ACCESS_RECOVERY_JOB, {}));
    expect(spy).toHaveBeenCalledOnce();
    await processor.process(job('something-else', { revocationId: REV_ID }));
    expect(service.execute).not.toHaveBeenCalled();
    expect(repository.listPendingBefore).not.toHaveBeenCalled();
  });

  it('throws a sanitized error when execute fails and never marks anything completed', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { processor, service } = setup();
    service.execute.mockRejectedValue(new Error('token=secret-jwt-should-not-be-logged'));

    await expect(processor.process(job('revoke', { revocationId: REV_ID }, 1))).rejects.toThrow(
      /^Voice revocation failed \(/,
    );
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-jwt');
  });
});

describe('VoiceRevocationProcessor scheduler (UL-767)', () => {
  it('registers upsertJobScheduler on bootstrap, re-registers on interval, clears on destroy', async () => {
    vi.useFakeTimers();
    const { processor, queue } = setup();
    processor.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(1);
    expect(queue.upsertJobScheduler).toHaveBeenLastCalledWith(
      VOICE_ACCESS_RECOVERY_SCHEDULER_ID,
      { every: VOICE_ACCESS_RECOVERY_EVERY_MS },
      { name: VOICE_ACCESS_RECOVERY_JOB },
    );

    await vi.advanceTimersByTimeAsync(VOICE_ACCESS_RECOVERY_RESCHEDULE_MS);
    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(2);

    processor.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(VOICE_ACCESS_RECOVERY_RESCHEDULE_MS);
    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(2);
  });

  it('survives Redis loss of the scheduler and re-registers it on the next interval', async () => {
    vi.useFakeTimers();
    const { processor, queue } = setup();
    queue.upsertJobScheduler.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    processor.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);

    queue.upsertJobScheduler.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(VOICE_ACCESS_RECOVERY_RESCHEDULE_MS);
    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(2);
    processor.onModuleDestroy();
  });
});

describe('VoiceRevocationProcessor.recover (UL-767)', () => {
  it('does nothing while voice is off and picks the open rows up once it is on', async () => {
    const { processor, service, repository, queue } = setup();
    repository.listPendingBefore.mockResolvedValue([
      { id: REV_ID, jobId: JOB_ID, createdAt: new Date() },
    ]);
    const retry = vi.fn().mockResolvedValue(undefined);
    // The job a worker without voice finished as `skipped`.
    queue.getJobState.mockResolvedValue('completed');
    queue.getJob.mockResolvedValue({ retry });

    service.enabled = false;
    await expect(processor.recover()).resolves.toEqual({ examined: 0, retried: 0, added: 0 });
    expect(repository.listPendingBefore).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();

    service.enabled = true;
    await expect(processor.recover()).resolves.toMatchObject({ examined: 1, retried: 1 });
  });

  it('skips live jobs and leaves failed/completed to retry and unknown to re-add with same jobId', async () => {
    const { processor, repository, queue } = setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-25T12:00:00.000Z'));
    const rows = [
      'waiting',
      'active',
      'delayed',
      'prioritized',
      'failed',
      'completed',
      'unknown',
    ].map((state, index) => ({
      id: `00000000-0000-7000-8000-${String(index).padStart(12, '0')}`,
      jobId: `job-${String(index)}`,
      state,
      createdAt: new Date('2026-12-25T11:00:00.000Z'),
    }));
    repository.listPendingBefore.mockResolvedValueOnce(rows);
    const retry = vi.fn().mockResolvedValue(undefined);
    queue.getJobState.mockImplementation((id: string) =>
      Promise.resolve(rows.find((row) => row.jobId === id)?.state ?? 'unknown'),
    );
    queue.getJob.mockImplementation((id: string) =>
      Promise.resolve(
        rows.some(
          (row) => row.jobId === id && (row.state === 'failed' || row.state === 'completed'),
        )
          ? { retry }
          : undefined,
      ),
    );

    const result = await processor.recover();

    expect(repository.listPendingBefore).toHaveBeenCalledWith(
      new Date(Date.now() - VOICE_ACCESS_RECOVERY_GRACE_MS),
      VOICE_ACCESS_RECOVERY_PAGE,
      undefined,
    );
    expect(retry).toHaveBeenCalledTimes(2);
    expect(retry).toHaveBeenNthCalledWith(1, 'failed', {
      resetAttemptsMade: true,
      resetAttemptsStarted: true,
    });
    expect(retry).toHaveBeenNthCalledWith(2, 'completed', {
      resetAttemptsMade: true,
      resetAttemptsStarted: true,
    });
    expect(queue.add).toHaveBeenCalledExactlyOnceWith(
      'revoke',
      { revocationId: rows[6]!.id },
      {
        attempts: 5,
        backoff: { type: 'exponential', delay: 2_000 },
        jobId: rows[6]!.jobId,
      },
    );
    expect(result).toEqual({ examined: 7, retried: 2, added: 1 });
    expect(queue.getJob).toHaveBeenCalledTimes(2);
  });

  it('does not add an unknown job if a second state read finds it already queued', async () => {
    const { processor, repository, queue } = setup();
    repository.listPendingBefore.mockResolvedValueOnce([
      { id: REV_ID, jobId: JOB_ID, createdAt: new Date() },
    ]);
    queue.getJobState.mockResolvedValueOnce('unknown').mockResolvedValueOnce('waiting');

    const result = await processor.recover();
    expect(queue.add).not.toHaveBeenCalled();
    expect(result.added).toBe(0);
  });

  it('paginates by keyset and resumes the next tick from the cursor after a capped tick', async () => {
    const { processor, repository, queue } = setup();
    queue.getJobState.mockResolvedValue('waiting');
    let seq = 0;
    const makeRow = () => {
      seq += 1;
      return {
        id: `id-${String(seq).padStart(6, '0')}`,
        jobId: `job-${String(seq)}`,
        createdAt: new Date(1_700_000_000_000 + seq),
      };
    };
    const fullPage = () => Array.from({ length: VOICE_ACCESS_RECOVERY_PAGE }, () => makeRow());

    // An uncapped run (one full page + one short page) resets its cursor for the next tick.
    const page1 = fullPage();
    repository.listPendingBefore.mockReset();
    repository.listPendingBefore.mockResolvedValueOnce(page1).mockResolvedValueOnce([makeRow()]);
    await processor.recover();
    expect(repository.listPendingBefore).toHaveBeenNthCalledWith(
      2,
      expect.any(Date),
      VOICE_ACCESS_RECOVERY_PAGE,
      { createdAt: page1.at(-1)!.createdAt, id: page1.at(-1)!.id },
    );
    repository.listPendingBefore.mockClear();
    repository.listPendingBefore.mockResolvedValueOnce([]);
    await processor.recover();
    expect(repository.listPendingBefore.mock.calls[0]?.[2]).toBeUndefined();

    // A tick hitting MAX_ROWS stops and leaves its place to the next tick.
    repository.listPendingBefore.mockReset();
    const pages = VOICE_ACCESS_RECOVERY_MAX_ROWS / VOICE_ACCESS_RECOVERY_PAGE;
    let lastPage: ReturnType<typeof makeRow>[] = [];
    for (let p = 0; p < pages; p += 1) {
      lastPage = fullPage();
      repository.listPendingBefore.mockResolvedValueOnce(lastPage);
    }
    await processor.recover();
    expect(repository.listPendingBefore).toHaveBeenCalledTimes(pages);

    repository.listPendingBefore.mockClear();
    repository.listPendingBefore.mockResolvedValueOnce([]);
    await processor.recover();
    expect(repository.listPendingBefore.mock.calls[0]?.[2]).toEqual({
      createdAt: lastPage.at(-1)!.createdAt,
      id: lastPage.at(-1)!.id,
    });
  });

  it('ignores JobNotExist / JobNotInState races during retry but rethrows other errors', async () => {
    const { processor, repository, queue } = setup();
    repository.listPendingBefore.mockResolvedValue([
      { id: REV_ID, jobId: JOB_ID, createdAt: new Date() },
    ]);
    queue.getJobState.mockResolvedValue('failed');
    const jobError = Object.assign(new Error('job not in state'), {
      code: ErrorCode.JobNotInState,
    });
    const retry = vi.fn().mockRejectedValueOnce(jobError).mockRejectedValueOnce(new Error('boom'));
    queue.getJob.mockResolvedValue({ retry });

    await expect(processor.recover()).resolves.toMatchObject({ retried: 0 });
    await expect(processor.recover()).rejects.toThrow('boom');
  });
});

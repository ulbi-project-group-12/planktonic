import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  COMPLETED_RECOVERY_MAIL_JOB,
  SWEEP_RECOVERY_JOB,
  type RecoveryCompletedMailJob,
  type TwoFactorRecoveryJobData,
  type TwoFactorRecoveryJobResult,
  type TwoFactorRecoveryQueue,
} from './two-factor-recovery.queue.js';
import { TwoFactorRecoveryProcessor } from './two-factor-recovery.processor.js';
import type { TwoFactorRecoveryRepository } from './two-factor-recovery.repository.js';
import type { TwoFactorRecoveryService } from './two-factor-recovery.service.js';

const RECOVERY_ID = '019a8f00-0000-7000-8000-0000000000aa';
const MAIL: RecoveryCompletedMailJob = {
  recoveryId: RECOVERY_ID,
  email: 'ada@example.com',
  locale: 'en',
  executeAt: '2026-12-15T12:00:00.000Z',
};

function job(name: string, data: TwoFactorRecoveryJobData) {
  return { name, data } as Job<TwoFactorRecoveryJobData, TwoFactorRecoveryJobResult>;
}

function setup() {
  const complete = vi.fn().mockResolvedValue('completed');
  const sendCompletionLetter = vi.fn().mockResolvedValue(true);
  const findDuePending = vi.fn().mockResolvedValue([]);
  const requeue = vi.fn().mockResolvedValue(true);
  const processor = new TwoFactorRecoveryProcessor(
    { complete, sendCompletionLetter } as unknown as TwoFactorRecoveryService,
    { findDuePending } as unknown as TwoFactorRecoveryRepository,
    { requeue, scheduleSweep: vi.fn() } as unknown as TwoFactorRecoveryQueue,
  );
  return { processor, complete, sendCompletionLetter, findDuePending, requeue };
}

describe('TwoFactorRecoveryProcessor', () => {
  it('completes the recovery of a delayed job', async () => {
    const { processor, complete } = setup();

    await expect(processor.process(job('complete', { recoveryId: RECOVERY_ID }))).resolves.toEqual({
      outcome: 'completed',
    });
    expect(complete).toHaveBeenCalledWith(RECOVERY_ID);
  });

  it('sends the completion letter of an outbox job', async () => {
    const { processor, sendCompletionLetter } = setup();

    await expect(processor.process(job(COMPLETED_RECOVERY_MAIL_JOB, MAIL))).resolves.toEqual({
      outcome: 'completion_mail_sent',
    });
    expect(sendCompletionLetter).toHaveBeenCalledWith(MAIL);
  });

  it('fails the job when the completion letter was not accepted, so BullMQ retries it', async () => {
    const { processor, sendCompletionLetter } = setup();
    sendCompletionLetter.mockResolvedValue(false);

    await expect(processor.process(job(COMPLETED_RECOVERY_MAIL_JOB, MAIL))).rejects.toThrow(
      'not accepted',
    );
  });

  it('requeues due recoveries on a sweep', async () => {
    const { processor, findDuePending, requeue, complete } = setup();
    const row = { id: RECOVERY_ID, executeAt: new Date('2026-12-15T12:00:00.000Z') };
    findDuePending.mockResolvedValue([row]);

    await expect(processor.process(job(SWEEP_RECOVERY_JOB, {}))).resolves.toEqual({
      outcome: 'swept',
      queued: 1,
    });
    expect(requeue).toHaveBeenCalledWith(row, expect.any(Number));
    expect(complete).not.toHaveBeenCalled();
  });
});

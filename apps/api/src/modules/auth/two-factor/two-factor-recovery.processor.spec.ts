import type { Job } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIVATE_RECOVERY_JOB,
  COMPLETED_RECOVERY_MAIL_JOB,
  DISCONNECT_SESSIONS_JOB,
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
  const activateConfirmedDraft = vi.fn().mockResolvedValue('activated');
  const recoverPendingDraft = vi.fn().mockResolvedValue('activated');
  const sendCompletionLetter = vi.fn().mockResolvedValue(true);
  const disconnectRevokedSessions = vi.fn().mockResolvedValue(undefined);
  const findDuePending = vi.fn().mockResolvedValue([]);
  const findRecoverableDrafts = vi.fn().mockResolvedValue([]);
  const requeue = vi.fn().mockResolvedValue(true);
  const scheduleSweep = vi.fn().mockResolvedValue(undefined);
  const processor = new TwoFactorRecoveryProcessor(
    {
      complete,
      activateConfirmedDraft,
      recoverPendingDraft,
      sendCompletionLetter,
      disconnectRevokedSessions,
    } as unknown as TwoFactorRecoveryService,
    { findDuePending, findRecoverableDrafts } as unknown as TwoFactorRecoveryRepository,
    { requeue, scheduleSweep } as unknown as TwoFactorRecoveryQueue,
  );
  return {
    processor,
    complete,
    activateConfirmedDraft,
    recoverPendingDraft,
    sendCompletionLetter,
    disconnectRevokedSessions,
    findDuePending,
    findRecoverableDrafts,
    requeue,
    scheduleSweep,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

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

  it('disconnects revoked sessions of an outbox job and propagates relay failures for retry', async () => {
    const { processor, disconnectRevokedSessions } = setup();
    const sessionIds = ['019a8f00-0000-7000-8000-0000000000bb'];

    await expect(processor.process(job(DISCONNECT_SESSIONS_JOB, { sessionIds }))).resolves.toEqual({
      outcome: 'sessions_disconnected',
    });
    expect(disconnectRevokedSessions).toHaveBeenCalledWith(sessionIds);

    disconnectRevokedSessions.mockRejectedValueOnce(new Error('Redis relay is not ready'));
    await expect(processor.process(job(DISCONNECT_SESSIONS_JOB, { sessionIds }))).rejects.toThrow(
      'not ready',
    );
  });

  it('activates a confirmed recovery draft on an activation job', async () => {
    const { processor, activateConfirmedDraft } = setup();

    await expect(
      processor.process(job(ACTIVATE_RECOVERY_JOB, { recoveryId: RECOVERY_ID })),
    ).resolves.toEqual({ outcome: 'activated' });
    expect(activateConfirmedDraft).toHaveBeenCalledWith(RECOVERY_ID);
  });

  it('requeues due recoveries and recovers stale drafts on a sweep', async () => {
    const {
      processor,
      findDuePending,
      findRecoverableDrafts,
      recoverPendingDraft,
      requeue,
      complete,
    } = setup();
    const row = { id: RECOVERY_ID, executeAt: new Date('2026-12-15T12:00:00.000Z') };
    const draft = { id: 'draft-1', executeAt: new Date('2026-12-15T12:00:00.000Z') };
    findRecoverableDrafts.mockResolvedValue([draft as never]);
    findDuePending.mockResolvedValue([row]);

    await expect(processor.process(job(SWEEP_RECOVERY_JOB, {}))).resolves.toEqual({
      outcome: 'swept',
      queued: 1,
    });
    expect(recoverPendingDraft).toHaveBeenCalledWith(draft, expect.any(Date));
    expect(requeue).toHaveBeenCalledWith(row, expect.any(Number));
    expect(complete).not.toHaveBeenCalled();
  });

  it('retries sweep registration after transient startup failures until it succeeds', async () => {
    vi.useFakeTimers();
    const { processor, scheduleSweep } = setup();
    scheduleSweep
      .mockRejectedValueOnce(new Error('READONLY'))
      .mockRejectedValueOnce(new Error('ETIMEDOUT'))
      .mockResolvedValueOnce(undefined);

    processor.onApplicationBootstrap();
    await Promise.resolve();
    await Promise.resolve();
    expect(scheduleSweep).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(scheduleSweep).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(scheduleSweep).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(scheduleSweep).toHaveBeenCalledTimes(3);
    processor.onApplicationShutdown();
  });

  it('stops retrying sweep registration on shutdown', async () => {
    vi.useFakeTimers();
    const { processor, scheduleSweep } = setup();
    scheduleSweep.mockRejectedValue(new Error('Redis down'));

    processor.onApplicationBootstrap();
    await Promise.resolve();
    await Promise.resolve();
    expect(scheduleSweep).toHaveBeenCalledTimes(1);

    processor.onApplicationShutdown();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(scheduleSweep).toHaveBeenCalledTimes(1);
  });
});

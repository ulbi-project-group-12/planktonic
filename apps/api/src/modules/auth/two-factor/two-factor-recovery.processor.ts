import { Processor } from '@nestjs/bullmq';
import type { OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import type { Job } from 'bullmq';
import { QUEUES } from '../../../core/queue/queue-names.js';
import { QueueProcessor } from '../../../core/queue/queue-processor.js';
import {
  ACTIVATE_RECOVERY_JOB,
  COMPLETED_RECOVERY_MAIL_JOB,
  type CompleteRecoveryJob,
  DISCONNECT_SESSIONS_JOB,
  type DisconnectSessionsJob,
  type RecoveryCompletedMailJob,
  SWEEP_RECOVERY_JOB,
  type TwoFactorRecoveryJobData,
  type TwoFactorRecoveryJobResult,
  TwoFactorRecoveryQueue,
} from './two-factor-recovery.queue.js';
import { TwoFactorRecoveryRepository } from './two-factor-recovery.repository.js';
import { TwoFactorRecoveryService } from './two-factor-recovery.service.js';

/** Most due recoveries one sweep queues; the next minute takes the rest. */
const SWEEP_BATCH = 100;
const STALE_DRAFT_MS = 5 * 60_000;
const SWEEP_RETRY_BASE_MS = 1_000;
const SWEEP_RETRY_MAX_MS = 30_000;

/**
 * Worker side of delayed two-factor recovery (UL-486): the precise delayed job completes one
 * row; the minute sweep re-queues rows whose job was lost while Redis or the worker was down,
 * and the outbox's `completed-mail` job retries the security letter of a finished recovery.
 */
@Processor(QUEUES.twoFactorRecovery)
export class TwoFactorRecoveryProcessor
  extends QueueProcessor
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private sweepRetryTimer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(
    private readonly service: TwoFactorRecoveryService,
    private readonly repository: TwoFactorRecoveryRepository,
    private readonly queue: TwoFactorRecoveryQueue,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    this.scheduleSweep(0);
  }

  onApplicationShutdown(): void {
    this.stopped = true;
    this.clearSweepRetry();
  }

  private scheduleSweep(attempt: number): void {
    if (this.stopped) return;
    this.queue
      .scheduleSweep()
      .then(() => {
        this.clearSweepRetry();
      })
      .catch((error: unknown) => {
        this.logger.error(
          `Could not schedule the recovery sweep: ${error instanceof Error ? error.message : String(error)}`,
        );
        if (this.stopped) return;
        const delay = Math.min(SWEEP_RETRY_MAX_MS, SWEEP_RETRY_BASE_MS * 2 ** Math.min(attempt, 5));
        this.clearSweepRetry();
        this.sweepRetryTimer = setTimeout(() => {
          this.sweepRetryTimer = undefined;
          this.scheduleSweep(attempt + 1);
        }, delay);
        this.sweepRetryTimer.unref();
      });
  }

  private clearSweepRetry(): void {
    if (this.sweepRetryTimer !== undefined) {
      clearTimeout(this.sweepRetryTimer);
      this.sweepRetryTimer = undefined;
    }
  }

  async process(
    job: Job<TwoFactorRecoveryJobData, TwoFactorRecoveryJobResult>,
  ): Promise<TwoFactorRecoveryJobResult> {
    if (job.name === SWEEP_RECOVERY_JOB) return this.sweep();
    if (job.name === ACTIVATE_RECOVERY_JOB) {
      const data = job.data as CompleteRecoveryJob;
      if (typeof data.recoveryId !== 'string') {
        throw new Error('Recovery activation job has no payload');
      }
      const outcome = await this.service.activateConfirmedDraft(data.recoveryId);
      return { outcome };
    }
    if (job.name === COMPLETED_RECOVERY_MAIL_JOB) {
      const data = job.data as RecoveryCompletedMailJob;
      if (typeof data.recoveryId !== 'string' || typeof data.email !== 'string') {
        throw new Error('Recovery completion mail job has no payload');
      }
      if (!(await this.service.sendCompletionLetter(data))) {
        throw new Error('Recovery completion letter was not accepted by the mail transport');
      }
      return { outcome: 'completion_mail_sent' };
    }
    if (job.name === DISCONNECT_SESSIONS_JOB) {
      const data = job.data as DisconnectSessionsJob;
      if (!Array.isArray(data.sessionIds)) {
        throw new Error('Recovery session disconnect job has no payload');
      }
      await this.service.disconnectRevokedSessions(data.sessionIds);
      return { outcome: 'sessions_disconnected' };
    }
    const data = job.data as CompleteRecoveryJob;
    if (typeof data.recoveryId !== 'string') {
      throw new Error('Recovery completion job has no payload');
    }
    const outcome = await this.service.complete(data.recoveryId);
    return { outcome };
  }

  private async sweep(): Promise<TwoFactorRecoveryJobResult> {
    const now = new Date();
    const staleBefore = new Date(now.getTime() - STALE_DRAFT_MS);
    for (const draft of await this.repository.findRecoverableDrafts(staleBefore, SWEEP_BATCH)) {
      await this.service.recoverPendingDraft(draft, now);
    }
    let queued = 0;
    for (const row of await this.repository.findDuePending(now, SWEEP_BATCH)) {
      if (await this.queue.requeue(row, now.getTime())) queued += 1;
    }
    return { outcome: 'swept', queued };
  }
}

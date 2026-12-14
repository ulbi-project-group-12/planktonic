import { Processor } from '@nestjs/bullmq';
import type { OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'bullmq';
import { QUEUES } from '../../../core/queue/queue-names.js';
import { QueueProcessor } from '../../../core/queue/queue-processor.js';
import {
  COMPLETED_RECOVERY_MAIL_JOB,
  type CompleteRecoveryJob,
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

/**
 * Worker side of delayed two-factor recovery (UL-486): the precise delayed job completes one
 * row; the minute sweep re-queues rows whose job was lost while Redis or the worker was down,
 * and the outbox's `completed-mail` job retries the security letter of a finished recovery.
 */
@Processor(QUEUES.twoFactorRecovery)
export class TwoFactorRecoveryProcessor extends QueueProcessor implements OnApplicationBootstrap {
  constructor(
    private readonly service: TwoFactorRecoveryService,
    private readonly repository: TwoFactorRecoveryRepository,
    private readonly queue: TwoFactorRecoveryQueue,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    this.queue.scheduleSweep().catch((error: unknown) => {
      this.logger.error(
        `Could not schedule the recovery sweep: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  async process(
    job: Job<TwoFactorRecoveryJobData, TwoFactorRecoveryJobResult>,
  ): Promise<TwoFactorRecoveryJobResult> {
    if (job.name === SWEEP_RECOVERY_JOB) return this.sweep();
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
    const data = job.data as CompleteRecoveryJob;
    if (typeof data.recoveryId !== 'string') {
      throw new Error('Recovery completion job has no payload');
    }
    const outcome = await this.service.complete(data.recoveryId);
    return { outcome };
  }

  private async sweep(): Promise<TwoFactorRecoveryJobResult> {
    const now = new Date();
    let queued = 0;
    for (const row of await this.repository.findDuePending(now, SWEEP_BATCH)) {
      if (await this.queue.requeue(row, now.getTime())) queued += 1;
    }
    return { outcome: 'swept', queued };
  }
}

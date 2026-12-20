import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { QUEUES } from '../../../core/queue/queue-names.js';

/** The delayed job that completes one recovery. */
export const COMPLETE_RECOVERY_JOB = 'complete';
/** Activates a DRAFT whose notification letter was already accepted by the mail transport. */
export const ACTIVATE_RECOVERY_JOB = 'activate';
/** The repeatable job that re-queues due recoveries whose job was lost. */
export const SWEEP_RECOVERY_JOB = 'sweep';
/** The outbox job that sends the completion letter (UL-486). */
export const COMPLETED_RECOVERY_MAIL_JOB = 'completed-mail';
/** The outbox job that disconnects sessions revoked by a completed recovery (UL-486). */
export const DISCONNECT_SESSIONS_JOB = 'disconnect-sessions';
export const SWEEP_RECOVERY_SCHEDULER_ID = 'two-factor-recovery-sweep';
export const SWEEP_RECOVERY_EVERY_MS = 60_000;

export interface CompleteRecoveryJob {
  recoveryId: string;
}

/** The outbox payload of the completion letter; it never reads the account back. */
export interface RecoveryCompletedMailJob {
  recoveryId: string;
  email: string;
  locale: string | null;
  executeAt: string;
}

/** The outbox payload of revoked session disconnects for a completed recovery. */
export interface DisconnectSessionsJob {
  sessionIds: string[];
}

/** The sweep carries no data; the real jobs carry theirs. */
export type TwoFactorRecoveryJobData =
  CompleteRecoveryJob | RecoveryCompletedMailJob | DisconnectSessionsJob | Record<string, never>;

export type TwoFactorRecoveryJobResult =
  | { outcome: 'completed' | 'cancelled' | 'skipped' | 'activated' }
  | { outcome: 'completion_mail_sent' | 'sessions_disconnected' }
  | { outcome: 'swept'; queued: number };

/** No ':' in a BullMQ custom id. */
export function completeRecoveryJobId(recoveryId: string): string {
  return `complete-${recoveryId}`;
}

export function activateRecoveryJobId(recoveryId: string): string {
  return `activate-${recoveryId}`;
}

/** Transient database and Redis errors retry; an already cancelled/completed row is a no-op. */
export const COMPLETE_RECOVERY_ATTEMPTS = 5;

/**
 * Producer side of the recovery queue. The direct delayed job makes the completion precise; the
 * worker's minute sweep is the backstop for a lost job or a Redis outage at request time.
 */
@Injectable()
export class TwoFactorRecoveryQueue {
  private readonly logger = new Logger(TwoFactorRecoveryQueue.name);

  constructor(
    @InjectQueue(QUEUES.twoFactorRecovery)
    private readonly queue: Queue<TwoFactorRecoveryJobData, TwoFactorRecoveryJobResult>,
  ) {}

  async enqueue(row: { id: string; executeAt: Date }, now = Date.now()): Promise<void> {
    await this.queue.add(
      COMPLETE_RECOVERY_JOB,
      { recoveryId: row.id },
      {
        jobId: completeRecoveryJobId(row.id),
        delay: Math.max(0, row.executeAt.getTime() - now),
        attempts: COMPLETE_RECOVERY_ATTEMPTS,
        backoff: { type: 'exponential', delay: 5_000 },
      },
    );
  }

  /** Makes sure a due recovery has a live job, replacing a finished one with fresh attempts. */
  async requeue(row: { id: string; executeAt: Date }, now = Date.now()): Promise<boolean> {
    const job = await this.queue.getJob(completeRecoveryJobId(row.id));
    if (job !== undefined) {
      const state = await job.getState();
      if (state !== 'failed' && state !== 'completed') return false;
      await job.remove();
    }
    await this.enqueue(row, now);
    return true;
  }

  /** A Redis outage does not fail the user's request: the sweep reaches the row once it is due. */
  async enqueueOrLeaveToSweep(row: { id: string; executeAt: Date }): Promise<void> {
    try {
      await this.enqueue(row);
    } catch (error) {
      this.logger.warn(
        `Two-factor recovery ${row.id} not queued, the sweep will: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Queues activation for a draft whose letter was accepted when the immediate DB update failed.
   * Never throws: if Redis is also unreachable, the sweep recovers the draft once it sees it.
   */
  async enqueueActivation(recoveryId: string): Promise<void> {
    try {
      await this.queue.add(
        ACTIVATE_RECOVERY_JOB,
        { recoveryId },
        {
          jobId: activateRecoveryJobId(recoveryId),
          attempts: COMPLETE_RECOVERY_ATTEMPTS,
          backoff: { type: 'exponential', delay: 5_000 },
        },
      );
    } catch (error) {
      this.logger.warn(
        `Two-factor recovery ${recoveryId} activation not queued, the sweep will: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Removes the waiting jobs of a cancelled recovery. Best effort and never throws: a job that
   * stays (a Redis outage, or a worker running it now) does nothing on a CANCELLED row.
   */
  async removeOrLeaveAsNoop(recoveryId: string): Promise<void> {
    try {
      await this.queue.remove(completeRecoveryJobId(recoveryId));
      await this.queue.remove(activateRecoveryJobId(recoveryId));
    } catch (error) {
      this.logger.warn(
        `Jobs of cancelled two-factor recovery ${recoveryId} not removed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Registers the sweep. Idempotent: every worker upserts the same scheduler id. */
  async scheduleSweep(): Promise<void> {
    await this.queue.upsertJobScheduler(
      SWEEP_RECOVERY_SCHEDULER_ID,
      { every: SWEEP_RECOVERY_EVERY_MS },
      { name: SWEEP_RECOVERY_JOB },
    );
  }
}

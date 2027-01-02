import { InjectQueue, Processor } from '@nestjs/bullmq';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ErrorCode, type Queue } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { registerWithRetry } from '../../core/queue/register-with-retry.js';
import { GithubDeliveryRepository, type WaitingDelivery } from './github-delivery.repository.js';
import {
  addDeliveryJob,
  type GithubWebhookJob,
  githubWebhookJobId,
} from './github-delivery.service.js';

/** The repeatable job; the only one of this queue. */
export const GITHUB_DELIVERY_SWEEP_JOB = 'sweep';
export const GITHUB_DELIVERY_SWEEP_SCHEDULER_ID = 'github-delivery-sweep';
export const GITHUB_DELIVERY_SWEEP_EVERY_MS = 5 * 60_000;
/** Longer than the route needs to queue a job, and than the pauses between its attempts. */
export const GITHUB_DELIVERY_SWEEP_GRACE_MS = 10 * 60_000;
/** A delivery that is still not settled after so many attempts is given up. */
export const GITHUB_DELIVERY_MAX_ATTEMPTS = 15;
export const GITHUB_DELIVERY_SWEEP_PAGE = 100;
/** The most one run queues again, so that it does not flood the worker after an outage. */
export const GITHUB_DELIVERY_SWEEP_MAX_QUEUED = 200;

export interface GithubDeliverySweepResult {
  requeued: number;
  failed: number;
}

/**
 * Queues again the deliveries that are PENDING without a live job (UL-1024): the job never reached
 * Redis, Redis lost it, or BullMQ gave it up after a worker died with it. GitHub does not send them
 * again by itself.
 *
 * - The job's state is the proof, never the age alone: a job that waits, runs or is delayed for a
 *   newer worker is left alone.
 * - Never twice at once: the job id is the delivery's. Adding it is a no-op while a job has it, and an
 *   ended one is moved back in one step that fails unless it is still ended. So two sweeps, or a
 *   redelivery at the same moment, leave one job.
 * - Each time counts as an attempt, next to those of the worker: a delivery that kills every worker,
 *   or never gets to one, ends FAILED. A redelivery by hand starts the count anew.
 *
 * One attempt: the next run is the retry. A provider of `WorkerModule` only.
 */
@Processor(QUEUES.githubDeliverySweep)
export class GithubDeliverySweepProcessor
  extends QueueProcessor
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private stopRegistering: (() => void) | undefined;

  constructor(
    private readonly deliveries: GithubDeliveryRepository,
    @InjectQueue(QUEUES.githubWebhook) private readonly jobs: Queue<GithubWebhookJob>,
    @InjectQueue(QUEUES.githubDeliverySweep) private readonly queue: Queue,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    // Every worker upserts the same id, so there is one scheduler. Not awaited, as the retention's.
    this.stopRegistering = registerWithRetry(
      () =>
        this.queue.upsertJobScheduler(
          GITHUB_DELIVERY_SWEEP_SCHEDULER_ID,
          { every: GITHUB_DELIVERY_SWEEP_EVERY_MS },
          { name: GITHUB_DELIVERY_SWEEP_JOB },
        ),
      (error) => {
        this.logger.error(
          `Could not schedule the GitHub delivery sweep, will retry: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
  }

  onModuleDestroy(): void {
    this.stopRegistering?.();
  }

  async process(): Promise<GithubDeliverySweepResult> {
    const result: GithubDeliverySweepResult = { requeued: 0, failed: 0 };
    const before = new Date(Date.now() - GITHUB_DELIVERY_SWEEP_GRACE_MS);
    let after: WaitingDelivery | undefined;
    for (;;) {
      // Page after page: the oldest rows can all have live jobs, and a lost one comes behind them.
      const page = await this.deliveries.listPending(before, GITHUB_DELIVERY_SWEEP_PAGE, after);
      for (const row of page) {
        const outcome = await this.repair(row);
        if (!outcome) continue;
        result[outcome] += 1;
        this.logger.warn(`GitHub delivery ${row.deliveryId} had no live job: ${outcome}`);
        if (result.requeued >= GITHUB_DELIVERY_SWEEP_MAX_QUEUED) return result;
      }
      after = page.at(-1);
      if (!after || page.length < GITHUB_DELIVERY_SWEEP_PAGE) return result;
    }
  }

  private async repair({
    deliveryId,
    event,
  }: WaitingDelivery): Promise<keyof GithubDeliverySweepResult | null> {
    const jobId = githubWebhookJobId(deliveryId);
    const state = await this.jobs.getJobState(jobId);
    if (state !== 'failed' && state !== 'completed' && state !== 'unknown') return null;
    // Read after the job's state: the job may have settled it since the page was read.
    const attempts = await this.deliveries.pendingAttempts(deliveryId);
    if (attempts === null) return null;
    if (attempts >= GITHUB_DELIVERY_MAX_ATTEMPTS) {
      const reason = `Given up: not settled after ${String(attempts)} attempts`;
      return (await this.deliveries.giveUp(deliveryId, attempts, reason)) ? 'failed' : null;
    }
    const job = await this.jobs.getJob(jobId);
    if (!job || state === 'unknown') {
      if (job) {
        // Queued by someone else since, or data that no list of the queue holds: that never runs, and
        // blocks its id.
        if ((await this.jobs.getJobState(jobId)) !== 'unknown') return null;
        await job.remove();
      }
      await addDeliveryJob(this.jobs, { deliveryId, event, steps: job?.data.steps });
    } else {
      try {
        await job.retry(state, { resetAttemptsMade: true, resetAttemptsStarted: true });
      } catch (error) {
        if (isJobMoved(error)) return null;
        throw error;
      }
    }
    await this.deliveries.countRequeue(deliveryId);
    return 'requeued';
  }
}

/** BullMQ's answer that the job is gone or no longer in the expected state. */
function isJobMoved(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error)) return false;
  return error.code === ErrorCode.JobNotExist || error.code === ErrorCode.JobNotInState;
}

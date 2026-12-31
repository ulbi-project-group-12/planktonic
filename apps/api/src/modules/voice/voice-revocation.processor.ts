import { InjectQueue, Processor } from '@nestjs/bullmq';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { DelayedError, ErrorCode, type Job, type Queue } from 'bullmq';
import { z } from 'zod';
import { OUTBOX_EVENTS, VOICE_REVOKE_JOB } from '../../core/outbox/outbox-events.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { VoiceRevocationRepository } from './voice-revocation.repository.js';
import {
  VOICE_WATCH_EXPIRED_MS,
  VoiceRevocationService,
  type VoiceWatch,
} from './voice-revocation.service.js';

/** Job name of the periodic recovery sweep on `voice.access`. */
export const VOICE_ACCESS_RECOVERY_JOB = 'recover';
export const VOICE_ACCESS_RECOVERY_SCHEDULER_ID = 'voice-access-revocation-recovery';
export const VOICE_ACCESS_RECOVERY_EVERY_MS = 30_000;
/** How often the worker re-registers the scheduler: app Redis loss drops schedulers with jobs. */
export const VOICE_ACCESS_RECOVERY_RESCHEDULE_MS = 5 * 60_000;
/** Leaves normal outbox relay and initial attempts time to finish without a second sweep. */
export const VOICE_ACCESS_RECOVERY_GRACE_MS = 60_000;
export const VOICE_ACCESS_RECOVERY_PAGE = 200;
export const VOICE_ACCESS_RECOVERY_MAX_ROWS = 10_000;

/** How soon a call of an ended session that comes back is ended again (UL-1098). */
export const VOICE_WATCH_EVERY_MS = 15_000;
/**
 * The same once every token from before the watch has expired. Only a token that the ended session got
 * between two looks could still be used, so a long watch need not ask LiveKit as often.
 */
export const VOICE_WATCH_LATER_EVERY_MS = 60_000;

export function voiceWatchPause(watch: VoiceWatch, now: number): number {
  return now - watch.began < VOICE_WATCH_EXPIRED_MS
    ? VOICE_WATCH_EVERY_MS
    : VOICE_WATCH_LATER_EVERY_MS;
}

/** `watch` is written by this processor; losing the job only starts the watch anew. */
const revocationPayloadSchema = z.object({
  revocationId: z.uuid(),
  once: z.literal(true).optional(),
  watch: z.object({ began: z.number(), since: z.number(), seen: z.string().nullable() }).optional(),
});

export interface VoiceRecoveryResult {
  examined: number;
  retried: number;
  added: number;
}

const LIVE_JOB_STATES = new Set([
  'waiting',
  'active',
  'delayed',
  'prioritized',
  'waiting-children',
]);

/**
 * Each bare removal holds one database connection for the LiveKit call and the cutoff wait (up to
 * ~4 s). The worker's pool has 10 connections for the outbox relay and every other queue, so a
 * LiveKit that hangs may take only a few of them. Above 1 so that the cutoff waits of one large
 * removal (≤ ~1.1 s each) still overlap.
 */
export const VOICE_ACCESS_CONCURRENCY = 3;

/**
 * BullMQ processor of durable voice access revocations (UL-767, ADR-0010). Provider of
 * `VoiceWorkerModule` only (`WorkerModule`), never `AppModule`.
 *
 * - `revoke` executes `voice_revocations` rows idempotently; a failed RPC throws to BullMQ (bounded
 *   attempts/backoff from `OUTBOX_EVENTS`), never setting `completed_at`. While the call of an ended
 *   session could come back, the job is postponed and looks again (UL-1098).
 * - `recover` (Job Scheduler `voice-access-revocation-recovery` every 30 s, re-registered every
 *   5 min) repairs rows older than 60 s whose job is `failed`, `completed` (job finished but row
 *   unacknowledged) or `unknown` (lost with app Redis / never enqueued). It never removes jobs and
 *   has no terminal repair limit: a row stays pending until LiveKit confirms it. While voice is off
 *   it does nothing.
 */
@Processor(QUEUES.voiceAccess, { concurrency: VOICE_ACCESS_CONCURRENCY })
export class VoiceRevocationProcessor
  extends QueueProcessor
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private timer: NodeJS.Timeout | undefined;
  /** Where the last capped tick stopped; losing it on restart costs only an earlier rescan. */
  private resumeAfter: { createdAt: Date; id: string } | undefined;

  constructor(
    private readonly service: VoiceRevocationService,
    private readonly repository: VoiceRevocationRepository,
    @InjectQueue(QUEUES.voiceAccess) private readonly queue: Queue,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    this.schedule();
    this.timer = setInterval(() => {
      this.schedule();
    }, VOICE_ACCESS_RECOVERY_RESCHEDULE_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async process(job: Job, token?: string): Promise<unknown> {
    if (job.name === VOICE_ACCESS_RECOVERY_JOB) return this.recover();
    if (job.name !== VOICE_REVOKE_JOB) return undefined;
    const { revocationId, once, watch } = revocationPayloadSchema.parse(job.data);
    let outcome: Awaited<ReturnType<VoiceRevocationService['execute']>>;
    try {
      outcome = await this.service.execute(revocationId, watch);
    } catch (error) {
      // Sanitized reason only: never log token contents, LiveKit secrets or raw request payloads.
      const status = error instanceof Error && 'status' in error ? String(error.status) : undefined;
      const kind = error instanceof Error ? error.name : 'Error';
      this.logger.warn(
        `Voice revocation ${revocationId} failed (attempt ${String(job.attemptsMade + 1)}, ${kind}${
          status === undefined ? '' : ` status ${status}`
        })`,
      );
      throw new Error(`Voice revocation failed (${kind}${status ? ` ${status}` : ''})`, {
        cause: error,
      });
    }
    if (typeof outcome === 'string') return outcome;
    // The revocation's own job goes on with the watch.
    if (once) return 'watching';
    await job.updateData({ revocationId, watch: outcome });
    const now = Date.now();
    await job.moveToDelayed(now + voiceWatchPause(outcome, now), token);
    throw new DelayedError();
  }

  async recover(): Promise<VoiceRecoveryResult> {
    const result: VoiceRecoveryResult = { examined: 0, retried: 0, added: 0 };
    // Voice is off: the open rows wait, untouched, for a worker that can reach LiveKit.
    if (!this.service.enabled) return result;
    const olderThan = new Date(Date.now() - VOICE_ACCESS_RECOVERY_GRACE_MS);
    for (let seen = 0; seen < VOICE_ACCESS_RECOVERY_MAX_ROWS; seen += VOICE_ACCESS_RECOVERY_PAGE) {
      const page = await this.repository.listPendingBefore(
        olderThan,
        VOICE_ACCESS_RECOVERY_PAGE,
        this.resumeAfter,
      );
      result.examined += page.length;
      for (const row of page) {
        await this.repair(row.id, row.jobId, result);
      }
      if (page.length < VOICE_ACCESS_RECOVERY_PAGE) {
        this.resumeAfter = undefined;
        return result;
      }
      const last = page.at(-1);
      if (last) this.resumeAfter = { createdAt: last.createdAt, id: last.id };
    }
    return result;
  }

  private async repair(
    revocationId: string,
    jobId: string,
    result: VoiceRecoveryResult,
  ): Promise<void> {
    const state = await this.queue.getJobState(jobId);
    if (LIVE_JOB_STATES.has(state)) return;
    try {
      if (state === 'failed' || state === 'completed') {
        const job = await this.queue.getJob(jobId);
        if (!job) {
          await this.addMissing(jobId, revocationId, result);
          return;
        }
        await job.retry(state, { resetAttemptsMade: true, resetAttemptsStarted: true });
        result.retried += 1;
        return;
      }
      if (state === 'unknown') {
        // Someone may have queued it between the two reads; `jobId` keeps one job in BullMQ.
        if ((await this.queue.getJobState(jobId)) !== 'unknown') return;
        await this.addMissing(jobId, revocationId, result);
      }
    } catch (error) {
      // Another sweep or worker moved the job first: leave it to the next tick.
      if (isJobMoved(error)) return;
      throw error;
    }
  }

  private async addMissing(
    jobId: string,
    revocationId: string,
    result: VoiceRecoveryResult,
  ): Promise<void> {
    await this.queue.add(
      VOICE_REVOKE_JOB,
      { revocationId },
      {
        ...OUTBOX_EVENTS['voice.access_revoke_requested'].options,
        jobId,
      },
    );
    result.added += 1;
  }

  private schedule(): void {
    // Not awaited: while Redis is unreachable startup must not block; the interval retries.
    this.queue
      .upsertJobScheduler(
        VOICE_ACCESS_RECOVERY_SCHEDULER_ID,
        { every: VOICE_ACCESS_RECOVERY_EVERY_MS },
        { name: VOICE_ACCESS_RECOVERY_JOB },
      )
      .catch((error: unknown) => {
        const kind = error instanceof Error ? error.name : 'Error';
        this.logger.error(`Could not schedule voice revocation recovery (${kind})`);
      });
  }
}

/** BullMQ's answer that the job is gone or no longer in the expected state. */
function isJobMoved(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error)) return false;
  return error.code === ErrorCode.JobNotExist || error.code === ErrorCode.JobNotInState;
}

import { InjectQueue, Processor } from '@nestjs/bullmq';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ErrorCode, type Job, type Queue } from 'bullmq';
import { MetricsService } from '../../../core/metrics/metrics.service.js';
import { QUEUES } from '../../../core/queue/queue-names.js';
import { QueueProcessor } from '../../../core/queue/queue-processor.js';
import { RealtimePublisher } from '../../../core/realtime/realtime-publisher.js';
import {
  AI_GENERATE_JOB,
  AI_GENERATION_TIMEOUT_MS,
  type AiGenerateJob,
  aiGenerateJobOptions,
  type AiPriority,
} from '../ai-priority.js';
import { publishAiStatus } from '../ai-request-view.js';
import { AiRequestsRepository, type OpenAiRequest } from '../ai-requests.repository.js';
import { AiTokenBudget } from '../ai-token-budget.js';

/** The repeatable job; the only one of this queue. */
export const AI_REQUEST_SWEEP_JOB = 'sweep';
export const AI_REQUEST_SWEEP_SCHEDULER_ID = 'ai-request-sweep';
export const AI_REQUEST_SWEEP_EVERY_MS = 60_000;
/** How often the worker registers the scheduler again: Redis may have lost it with the jobs. */
export const AI_REQUEST_SWEEP_RESCHEDULE_MS = 10 * 60_000;
/** Covers the moment between storing a request and queueing its job, and a run's last steps. */
export const AI_REQUEST_SWEEP_GRACE_MS = 2 * 60_000;
/** How often one finished job is put back before its request ends with an error. */
export const AI_REQUEST_MAX_REPAIRS = 2;
/** Rows of one page, and the most one status may take in one tick; the next tick goes on there. */
export const AI_REQUEST_SWEEP_PAGE = 200;
export const AI_REQUEST_SWEEP_MAX_ROWS = 10_000;

export type AiSweepOutcome = 'requeued' | 'failed_queued' | 'failed_running';
export type AiRequestSweepResult = Record<AiSweepOutcome, number>;

type LostState = 'failed' | 'completed' | 'unknown';

/**
 * Repairs AI requests whose `ai.generate` job is lost (UL-847): BullMQ failed it by itself after
 * two stalls, Redis dropped it, or it never got there. Nobody else would move such a row again.
 *
 * - The job's state in Redis is the proof, never the row's age: a request the provider gate delays
 *   for hours (UL-539) or one in backoff has a live job and is left alone.
 * - QUEUED without a live job: the job is queued again, at most AI_REQUEST_MAX_REPAIRS times for a
 *   job that keeps failing; then the request ends `ai.generation_failed`. The queue limit
 *   (`ai.queue_timeout`) stays the generate processor's decision.
 * - RUNNING past the longest possible run without a live job: ends `ai.generation_failed`. It is
 *   not queued again, as the model may have been billed.
 * - No job is ever removed. A finished one is moved back in one step that fails unless the job is
 *   still finished, and adding a job is a no-op while one with its id exists. So a second sweep, a
 *   repeated POST or a cancel at the same moment leaves one job at most, and the row's guarded
 *   claim still allows one generation.
 * - A Redis or Postgres error ends the tick: a request never fails because Redis did not answer.
 *   The next tick is the retry.
 *
 * A provider of `WorkerModule` only (through `AiRequestSweepModule`).
 */
@Processor(QUEUES.aiRequestSweep)
export class AiRequestSweepProcessor
  extends QueueProcessor
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private timer: NodeJS.Timeout | undefined;
  /**
   * Where the last tick of this worker reached its cap. Losing it (a restart, another worker)
   * costs only time: that worker starts from the oldest rows and moves on the same way.
   */
  private readonly resumeAfter: Partial<Record<'QUEUED' | 'RUNNING', OpenAiRequest>> = {};

  constructor(
    private readonly repository: AiRequestsRepository,
    private readonly publisher: RealtimePublisher,
    private readonly metrics: MetricsService,
    @InjectQueue(QUEUES.aiGenerate) private readonly jobs: Queue<AiGenerateJob>,
    @InjectQueue(QUEUES.aiRequestSweep) private readonly queue: Queue,
    private readonly budget: AiTokenBudget,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    this.schedule();
    this.timer = setInterval(() => {
      this.schedule();
    }, AI_REQUEST_SWEEP_RESCHEDULE_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async process(): Promise<AiRequestSweepResult> {
    const result: AiRequestSweepResult = { requeued: 0, failed_queued: 0, failed_running: 0 };
    const queuedBefore = new Date(Date.now() - AI_REQUEST_SWEEP_GRACE_MS);
    const startedBefore = new Date(queuedBefore.getTime() - AI_GENERATION_TIMEOUT_MS);
    for (const [status, before] of [
      ['QUEUED', queuedBefore],
      ['RUNNING', startedBefore],
    ] as const) {
      for await (const row of this.openRequests(status, before)) {
        const state = await this.lostState(row.id);
        if (state === null) continue;
        const outcome =
          status === 'QUEUED'
            ? await this.repairQueued(row.id, state)
            : await this.fail(row, 'RUNNING');
        if (outcome === null) continue;
        result[outcome] += 1;
        this.metrics.aiRequestsSwept.inc({ outcome });
        this.logger.warn(`AI request ${row.id}: ${status} with a lost job (${state}), ${outcome}`);
      }
    }
    return result;
  }

  private schedule(): void {
    // Not awaited: while Redis is unreachable the worker's connection waits for it, and startup
    // must not wait with it. Repeating it keeps the time of the next run.
    this.queue
      .upsertJobScheduler(
        AI_REQUEST_SWEEP_SCHEDULER_ID,
        { every: AI_REQUEST_SWEEP_EVERY_MS },
        { name: AI_REQUEST_SWEEP_JOB },
      )
      .catch((error: unknown) => {
        this.logger.error(
          `Could not schedule the AI request sweep: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  /**
   * Oldest first, page after page: a fixed number of the oldest rows would be the same delayed
   * requests every minute, and a lost one behind them would never be reached. For the same reason
   * a tick that reaches its cap leaves its place to the next one.
   */
  private async *openRequests(
    status: 'QUEUED' | 'RUNNING',
    before: Date,
  ): AsyncGenerator<OpenAiRequest> {
    let after = this.resumeAfter[status];
    for (let seen = 0; seen < AI_REQUEST_SWEEP_MAX_ROWS; seen += AI_REQUEST_SWEEP_PAGE) {
      const page = await this.repository.listOpenBefore(
        status,
        before,
        AI_REQUEST_SWEEP_PAGE,
        after,
      );
      yield* page;
      if (page.length < AI_REQUEST_SWEEP_PAGE) {
        this.resumeAfter[status] = undefined;
        return;
      }
      after = page.at(-1);
    }
    this.resumeAfter[status] = after;
    this.logger.warn(
      `The sweep stopped after ${String(AI_REQUEST_SWEEP_MAX_ROWS)} ${status} AI requests: the next one goes on from there`,
    );
  }

  /** The state of a job that will not run by itself again, or null while it is alive. */
  private async lostState(requestId: string): Promise<LostState | null> {
    const state = await this.jobs.getJobState(requestId);
    return state === 'failed' || state === 'completed' || state === 'unknown' ? state : null;
  }

  private async repairQueued(requestId: string, state: LostState): Promise<AiSweepOutcome | null> {
    // Read after the job's state: a run that ended, or a cancel, since the list was read.
    const row = await this.repository.find(requestId);
    if (row?.status !== 'QUEUED') return null;

    const job = await this.jobs.getJob(requestId);
    if (!job) {
      // As AiRequestsService.enqueue does, with the stored priority.
      await this.jobs.add(
        AI_GENERATE_JOB,
        { requestId },
        aiGenerateJobOptions(requestId, row.priority as AiPriority),
      );
      return 'requeued';
    }
    if (state === 'unknown') {
      // Queued by someone else meanwhile, or data that no list of the queue holds any more: that
      // never runs and blocks its id.
      return (await this.lostState(requestId)) === 'unknown' ? this.fail(row, 'QUEUED') : null;
    }
    const repairs = repairsOf(job);
    if (repairs >= AI_REQUEST_MAX_REPAIRS) {
      // An overlapping sweep may have made the last repair since the state was read.
      return (await this.lostState(requestId)) === state ? this.fail(row, 'QUEUED') : null;
    }
    return (await this.retry(job, state, repairs + 1)) ? 'requeued' : null;
  }

  /**
   * Moves a finished job back to its queue with its own priority and all its attempts. Not
   * `remove()` and `add()`: `remove()` takes a job in any state, so it could take one that a
   * repeated POST has just queued and the gate has delayed.
   *
   * The count is a second command: a crash or a Redis error between the two allows one repair more.
   * Harmless, as only a request that never started, or was put back to QUEUED, is repaired.
   */
  private async retry(
    job: Job<AiGenerateJob>,
    state: 'failed' | 'completed',
    repairs: number,
  ): Promise<boolean> {
    try {
      await job.retry(state, { resetAttemptsMade: true, resetAttemptsStarted: true });
    } catch (error) {
      // Someone else moved or removed the job since its state was read. The next tick looks again.
      if (isJobMoved(error)) return false;
      throw error;
    }
    try {
      // Counted after the move, so only the sweep that made the repair counts it, and a count at
      // the cap is never seen before its job is back. Not in the job's data: the job may run by now
      // and store its `notBefore` there, which a write of the data read above would wipe.
      await job.updateProgress(repairs);
    } catch (error) {
      // Removed at once by a cancel: nothing is left to count.
      if (!isJobMoved(error)) throw error;
    }
    return true;
  }

  /**
   * Bound to the start the sweep saw. What it cannot see is a job that a repeated POST restores
   * between the last look at Redis and this update: that request ends with an error, its new job
   * is skipped, and nothing is sent to the model.
   */
  private async fail(
    row: Pick<OpenAiRequest, 'id' | 'userId' | 'startedAt'>,
    from: 'QUEUED' | 'RUNNING',
  ): Promise<AiSweepOutcome | null> {
    if (!(await this.repository.failSeen(row, from, 'ai.generation_failed'))) return null;
    publishAiStatus(this.publisher, row.userId, row.id, 'ERROR', 'ai.generation_failed');
    if (from === 'RUNNING') return 'failed_running';
    // Not for a RUNNING one: its run may have paid for a call, and settles itself if it still lives.
    await this.budget.settleRequest(this.repository, row.id);
    return 'failed_queued';
  }
}

/** How often the sweep put this job back: BullMQ's `progress`, a field no run of the job writes. */
function repairsOf({ progress }: Job<AiGenerateJob>): number {
  return typeof progress === 'number' ? progress : 0;
}

/** BullMQ's answer that the job is gone or no longer in the expected state. */
function isJobMoved(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error)) return false;
  return error.code === ErrorCode.JobNotExist || error.code === ErrorCode.JobNotInState;
}

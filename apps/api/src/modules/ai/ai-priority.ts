import type { JobsOptions } from 'bullmq';
import type { AiKind } from '@app/contracts';
import { FAILED_JOB_AGE_S } from '../../core/queue/queue.module.js';

/**
 * The one priority scale of `ai.generate` (lead's decision 2026-12-09); a lower number runs first.
 * Every `add()` must pass one: in BullMQ a job without a priority overtakes every prioritized job.
 * Enqueue only through {@link aiGenerateJobOptions}, which makes the priority a required argument.
 *
 * - INTERACTIVE: a question in the panel, a catch-up, a connection check.
 * - USER_ACTION: drafts the user asked for (tasks, a decision).
 * - BACKGROUND: summaries nobody waits for on screen (standup, weekly report).
 * - BULK: mass reindexing.
 */
export const AI_PRIORITY = { INTERACTIVE: 1, USER_ACTION: 5, BACKGROUND: 10, BULK: 20 } as const;

export type AiPriority = (typeof AI_PRIORITY)[keyof typeof AI_PRIORITY];

/** The priority a kind asked for through `POST /ai/requests` runs with. */
export const AI_KIND_PRIORITY = {
  CATCHUP: AI_PRIORITY.INTERACTIVE,
  QA: AI_PRIORITY.INTERACTIVE,
  TASKS: AI_PRIORITY.USER_ACTION,
  DECISION: AI_PRIORITY.USER_ACTION,
  PROJECT_SUMMARY: AI_PRIORITY.USER_ACTION,
  STANDUP: AI_PRIORITY.BACKGROUND,
  WEEKLY: AI_PRIORITY.BACKGROUND,
} as const satisfies Record<AiKind, AiPriority>;

/** An interactive request that waited longer than this in the queue ends `ai.queue_timeout`. */
export const AI_QUEUE_MAX_WAIT_MS = 10 * 60_000;

/** The longest one generation may run before the worker aborts it (`ai.provider_timeout`). */
export const AI_GENERATION_TIMEOUT_MS = 190_000;

export const AI_GENERATE_JOB = 'generate';

/**
 * Failed `ai.generate` jobs kept, more than the 1000 of the other queues: the job holds the count of
 * its repairs, and without the job the sweep (UL-847, every minute) starts that count again. So a
 * job has to outlive the failures of one round: as many as the open requests a round looks at.
 */
export const AI_FAILED_JOBS_KEPT = 10_000;

export interface AiGenerateJob {
  requestId: string;
  /** A job that sleeps in steps (UL-868): when its whole wait ends, in ms since the epoch. */
  notBefore?: number;
  /** What its last sleep at the gate was for (UL-848). Missing in a job of an older worker. */
  gate?: AiGateWait;
}

export interface AiGateWait {
  /** The closed gate; null for overloaded models, which no release ends. */
  key: string | null;
  /** The gate's epoch and limits at that time. When they have changed, the job asks at once. */
  mark?: string;
  /** For overloaded models: when the sleep ends (ms since the epoch), for the time its author sees. */
  until?: number;
}

/**
 * Options of every `ai.generate` job. The job id is the request id, so adding it again while the
 * job is still in Redis is a no-op. Two attempts: the second one only runs after a retryable
 * failure (5xx, timeout, lost connection), which put the row back to QUEUED first.
 */
export function aiGenerateJobOptions(requestId: string, priority: AiPriority): JobsOptions {
  return {
    jobId: requestId,
    priority,
    attempts: 2,
    backoff: { type: 'exponential', delay: 2_000, jitter: 0.5 },
    removeOnFail: { age: FAILED_JOB_AGE_S, count: AI_FAILED_JOBS_KEPT },
  };
}

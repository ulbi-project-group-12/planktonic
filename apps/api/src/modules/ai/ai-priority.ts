import type { JobsOptions } from 'bullmq';
import type { AiKind } from '@app/contracts';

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

export interface AiGenerateJob {
  requestId: string;
  /** How often the sweep put this job back after it was lost (UL-847). */
  repairs?: number;
  /** A job that sleeps in steps (UL-868): when its whole wait ends, in ms since the epoch. */
  notBefore?: number;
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
  };
}

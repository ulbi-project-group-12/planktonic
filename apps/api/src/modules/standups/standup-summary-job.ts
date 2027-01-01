import type { JobsOptions } from 'bullmq';
import { AI_GENERATION_TIMEOUT_MS } from '../ai/ai-priority.js';

export const STANDUP_SUMMARY_JOB = 'summarize';

/** The repeatable job of the same queue: ends the starts whose own job was lost (UL-1114). */
export const STANDUP_SUMMARY_SWEEP_JOB = 'sweep';
export const STANDUP_SUMMARY_SWEEP_SCHEDULER_ID = 'standup-summary-sweep';
export const STANDUP_SUMMARY_SWEEP_EVERY_MS = 5 * 60_000;
/** How often the worker registers the scheduler again: Redis may have lost it with the jobs. */
export const STANDUP_SUMMARY_SWEEP_RESCHEDULE_MS = 10 * 60_000;

/** Ids only: a job stays in Redis for days. */
export interface StandupSummaryJob {
  runId: string;
  runToken: string;
}

/** A summary not ready after this time counts as failed, and a new one may be started. */
export const STANDUP_SUMMARY_MAX_WAIT_MS = 15 * 60_000;

/** A job starts no later than this after the press, so it has ended before another one may start. */
export const STANDUP_SUMMARY_LAST_START_MS = STANDUP_SUMMARY_MAX_WAIT_MS - AI_GENERATION_TIMEOUT_MS;

export const standupSummaryJobId = (runToken: string): string => `sum-${runToken}`;

/** The token is the job's id: adding the job of one start again does nothing while it is there. */
export function standupSummaryJobOptions(runToken: string): JobsOptions {
  return {
    jobId: standupSummaryJobId(runToken),
    attempts: 2,
    backoff: { type: 'exponential', delay: 2_000, jitter: 0.5 },
  };
}

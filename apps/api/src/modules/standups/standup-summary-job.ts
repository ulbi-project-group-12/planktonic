import type { JobsOptions } from 'bullmq';
import { AI_GENERATION_TIMEOUT_MS } from '../ai/ai-priority.js';

export const STANDUP_SUMMARY_JOB = 'summarize';

/** Ids only: a job stays in Redis for days. */
export interface StandupSummaryJob {
  runId: string;
  runToken: string;
}

/** A summary not ready after this time counts as failed, and a new one may be started. */
export const STANDUP_SUMMARY_MAX_WAIT_MS = 15 * 60_000;

/** A job starts no later than this after the press, so it has ended before another one may start. */
export const STANDUP_SUMMARY_LAST_START_MS = STANDUP_SUMMARY_MAX_WAIT_MS - AI_GENERATION_TIMEOUT_MS;

/** The token is the job's id: adding the job of one start again does nothing while it is there. */
export function standupSummaryJobOptions(runToken: string): JobsOptions {
  return {
    jobId: `sum-${runToken}`,
    attempts: 2,
    backoff: { type: 'exponential', delay: 2_000, jitter: 0.5 },
  };
}

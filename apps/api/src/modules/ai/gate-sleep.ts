import { Logger } from '@nestjs/common';
import { ErrorCode, type Job } from 'bullmq';
import type { ProviderGate } from './provider-gate.js';

/** The longest one sleep at the gate lasts; a longer wait goes on in steps of this length. */
export const AI_MAX_SLEEP_MS = 10 * 60_000;

const logger = new Logger('AiGateSleep');

/** What a job sleeps for: the closed gate, and its epoch from before it was asked (null: unknown). */
export interface GateEpoch {
  key: string;
  epoch: string | null;
}

/**
 * Moves a running job to the delayed set for `ms`, at most {@link AI_MAX_SLEEP_MS}, without
 * spending an attempt; the caller then throws BullMQ's `DelayedError`. `asked` is null when the job
 * does not wait for a gate.
 *
 * A release (`AiGateWaiters`) first changes the epoch and then lists the sleeping jobs. So a job that
 * was not asleep yet when they were listed finds another epoch here and wakes itself. At worst it
 * asks a closed gate once more; without Redis it sleeps on, and asks after this step.
 */
export async function sleepAtGate(
  job: Pick<Job, 'id' | 'moveToDelayed' | 'promote'>,
  token: string | undefined,
  ms: number,
  gate: Pick<ProviderGate, 'epoch'>,
  asked: GateEpoch | null,
): Promise<void> {
  await job.moveToDelayed(Date.now() + Math.min(ms, AI_MAX_SLEEP_MS), token);
  if (!asked?.epoch) return;
  const now = await gate.epoch(asked.key);
  if (now === null || now === asked.epoch) return;
  try {
    await wakeJob(job);
  } catch (error) {
    // Not thrown: the job has slept already, and its lock is gone.
    const why = error instanceof Error ? error.message : String(error);
    logger.warn(`Job ${job.id ?? 'unknown'} did not wake after a release, it asks later (${why})`);
  }
}

/**
 * For a job that has just gone to sleep: wakes it when `isElsewhere` says that it waits at the wrong
 * gate (UL-950). Its workspace may have changed its AI provider while the job ran, when nobody could
 * wake it. Whoever changes it later finds the job asleep. Never throws: the job has slept already.
 */
export async function wakeIfElsewhere(
  job: Pick<Job, 'id' | 'promote'>,
  isElsewhere: () => Promise<boolean>,
): Promise<void> {
  try {
    if (await isElsewhere()) await wakeJob(job);
  } catch (error) {
    const why = error instanceof Error ? error.name : 'unknown';
    logger.warn(`Job ${job.id ?? 'unknown'} did not look where it waits, it asks later (${why})`);
  }
}

/** Ends the sleep of a job; false when it is no longer asleep. */
export async function wakeJob(job: Pick<Job, 'promote'>): Promise<boolean> {
  try {
    await job.promote();
    return true;
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === ErrorCode.JobNotInState || code === ErrorCode.JobNotExist) return false;
    throw error;
  }
}

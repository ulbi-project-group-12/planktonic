import type { Job } from 'bullmq';
import type { ProviderGate } from './provider-gate.js';

/**
 * Moves a running job to the delayed set until `wakeAt` without spending an attempt; the caller then
 * throws BullMQ's `DelayedError`. `epoch` is the gate's from before it was asked, null when there is
 * nothing to compare.
 *
 * A release (`AiGateWaiters`) first changes the epoch and then lists the sleeping jobs. So a job that
 * was not asleep yet when they were listed finds another epoch here and wakes itself. At worst it
 * asks a closed gate once more.
 */
export async function sleepAtGate(
  job: Pick<Job, 'moveToDelayed' | 'promote'>,
  token: string | undefined,
  wakeAt: number,
  gate: Pick<ProviderGate, 'epoch'>,
  epoch: string | null,
): Promise<void> {
  await job.moveToDelayed(wakeAt, token);
  if (epoch === null) return;
  const now = await gate.epoch();
  if (now === null || now === epoch) return;
  try {
    await job.promote();
  } catch {
    // The release, or its own time, has woken it meanwhile.
  }
}

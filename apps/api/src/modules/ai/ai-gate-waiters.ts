import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ErrorCode, type Job, type Queue } from 'bullmq';
import type { AiGateKey } from '@app/contracts';
import { QUEUES } from '../../core/queue/queue-names.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import { AI_PRIORITY, type AiGenerateJob } from './ai-priority.js';
import { AI_CHAT_GATE_KEY, type AiSharedLimits, isRaised, ProviderGate } from './provider-gate.js';

/** Jobs read or woken at once. */
const BATCH = 100;

/** How soon a wake-up that failed is tried again. */
export const AI_WAKE_RETRY_MS = 5_000;

/** Cancels within this time wake the line once, all together. */
export const AI_LINE_WAKE_MS = 10_000;

/**
 * Wakes the jobs that sleep because of the provider gate (UL-848): after an admin released a pause,
 * after `ai.shared_limits` was raised, and after waiting requests were cancelled.
 *
 * Runs in the api and in every worker. A worker reads a changed setting a little later than the api,
 * so a job that woke at the api's word may be refused by the old limits once more; the worker then
 * wakes it again when it has the new ones. Any number of processes may do this at the same time: a job
 * that is no longer asleep is left as it is, and one that wakes for nothing asks the gate and sleeps
 * again.
 */
@Injectable()
export class AiGateWaiters implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(AiGateWaiters.name);
  private limits?: AiSharedLimits;
  private stopListening?: () => void;
  private retry?: NodeJS.Timeout;
  private lineWake?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly gate: ProviderGate,
    private readonly settings: SettingsService,
    @InjectQueue(QUEUES.aiGenerate) private readonly requests: Queue,
    @InjectQueue(QUEUES.standupSummarize) private readonly summaries: Queue,
    @InjectQueue(QUEUES.aiIndex) private readonly index: Queue,
  ) {}

  onApplicationBootstrap(): void {
    this.limits = this.settings.get('ai.shared_limits');
    this.stopListening = this.settings.onChange((keys) => {
      if (!keys.has('ai.shared_limits')) return;
      const before = this.limits;
      this.limits = this.settings.get('ai.shared_limits');
      // A provider's pause stays: our own limit says nothing about it.
      if (before && isRaised(before, this.limits)) void this.wakeForLimits();
    });
  }

  onApplicationShutdown(): void {
    this.stopped = true;
    this.stopListening?.();
    clearTimeout(this.retry);
    clearTimeout(this.lineWake);
  }

  /**
   * A waiting request was cancelled: those behind it sleep until the window of a place that is no
   * longer theirs, so they ask again and get a new one. At most once per {@link AI_LINE_WAKE_MS}.
   */
  lineShortened(): void {
    if (this.stopped) return;
    this.lineWake ??= setTimeout(() => {
      this.lineWake = undefined;
      void this.wakeLine();
    }, AI_LINE_WAKE_MS).unref();
  }

  /**
   * Wakes what sleeps at the gate `key`, oldest first, and says how many. Call it after the gate's
   * epoch has changed (`sleepAtGate`). Throws when Redis fails: some may then sleep on.
   */
  async wake(key: AiGateKey): Promise<number> {
    let woken = 0;
    // A question embeds its text first, so a request may wait for the other gate as well.
    const queues =
      key === 'chat:shared' ? [this.requests, this.summaries] : [this.requests, this.index];
    for (const queue of queues) woken += await wakeQueue(queue);
    return woken;
  }

  private async wakeLine(): Promise<void> {
    try {
      const gate = await this.gate.peek(AI_CHAT_GATE_KEY, AI_PRIORITY.INTERACTIVE);
      // Places decide nothing during a pause or on a spent day.
      if (!gate.allowed && gate.reason !== 'minute') return;
      await this.gate.askAgain();
      await wakeQueue(this.requests);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.logger.warn(`AI requests cancelled, but the line was not woken (${why})`);
      this.lineShortened();
    }
  }

  private async wakeForLimits(): Promise<void> {
    clearTimeout(this.retry);
    try {
      await this.gate.askAgain();
      const woken = await this.wake('chat:shared');
      this.logger.log(`AI limits raised, jobs woken: ${String(woken)}`);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.logger.warn(`AI limits raised, but the waiting jobs were not woken (${why})`);
      if (this.stopped) return;
      clearTimeout(this.retry);
      this.retry = setTimeout(() => void this.wakeForLimits(), AI_WAKE_RETRY_MS);
      this.retry.unref();
    }
  }
}

async function wakeQueue(queue: Queue): Promise<number> {
  // All ids in one step: pages would shift while jobs leave the set, and skip some.
  const ids = await queue.getRanges(['delayed'], 0, -1, true);
  const asleep: Job[] = [];
  for (let from = 0; from < ids.length; from += BATCH) {
    const jobs = await Promise.all(
      ids.slice(from, from + BATCH).map((id) => queue.getJob(id) as Promise<Job | undefined>),
    );
    asleep.push(...jobs.filter((job) => job !== undefined).filter(mayWaitForGate));
  }
  // BullMQ runs jobs of one priority in the order they are woken.
  asleep.sort((a, b) => a.timestamp - b.timestamp);
  let woken = 0;
  for (let from = 0; from < asleep.length; from += BATCH) {
    const moved = await Promise.all(asleep.slice(from, from + BATCH).map(wakeJob));
    woken += moved.filter(Boolean).length;
  }
  return woken;
}

/**
 * A job that went back to sleep has started more often than it has spent attempts. That leaves out
 * the sweeps, changes that wait for more changes (`ai.index`) and a first retry. A retry of a job that
 * has slept before looks the same and comes early, once.
 */
function mayWaitForGate({ attemptsStarted, attemptsMade, data }: Job): boolean {
  if (attemptsStarted <= attemptsMade) return false;
  // It waits for overloaded models.
  const { gate, notBefore } = data as Partial<AiGenerateJob>;
  return !(gate === null && notBefore !== undefined && notBefore > Date.now());
}

/** False when it is no longer asleep. */
async function wakeJob(job: Job): Promise<boolean> {
  try {
    await job.promote();
    return true;
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === ErrorCode.JobNotInState || code === ErrorCode.JobNotExist) return false;
    throw error;
  }
}

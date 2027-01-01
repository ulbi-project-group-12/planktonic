import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Job, JobsOptions, Queue } from 'bullmq';
import type { AiProviderCheckErrorCode } from '@app/contracts';
import { apiError } from '../../core/errors/api-error.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { untilAborted } from './until-aborted.js';

export const AI_PROVIDER_CHECK_JOB = 'check';

/** How long an owner waits for the outcome. */
export const AI_PROVIDER_CHECK_WAIT_MS = 15_000;

const POLL_MS = 250;

/** Each save during a check starts another call; one who asks gets no more of them than this. */
const MAX_VERSIONS = 3;

/** No key and no address: the worker reads what is stored. */
export interface AiProviderCheckJob {
  workspaceId: string;
  /** Of the settings to check. */
  version: string;
  /** When the one who asked stops waiting (epoch ms): nothing is sent that could not end by then. */
  waitUntil: number;
}

/** `unsent`: nothing was found out, as the settings have changed or the time was up. */
export type AiProviderCheckOutcome = 'ok' | 'unsent' | AiProviderCheckErrorCode;

/**
 * One check of a workspace at a time, whoever asks and on whichever api: a further one gets the job that
 * is waiting or running. The outcome is kept for those who still look for it.
 */
export function checkJobOptions(workspaceId: string): JobsOptions {
  return { deduplication: { id: workspaceId }, removeOnComplete: { age: 60 } };
}

/**
 * The api side of a check of the own AI provider of a workspace (UL-1125): the key is opened in the
 * worker only, so the call is a job, and the api looks for its outcome.
 *
 * It looks at the job itself and does not listen to events of the queue: no further connection to
 * Redis, nothing to miss, and any api can wait for a job another one has added.
 */
@Injectable()
export class AiProviderChecks {
  private readonly logger = new Logger(AiProviderChecks.name);

  constructor(
    @InjectQueue(QUEUES.aiProviderCheck)
    private readonly queue: Queue<AiProviderCheckJob, AiProviderCheckOutcome>,
  ) {}

  /**
   * What the check of the settings `versionNow` found, null when they work; `ai.provider_timeout` after
   * {@link AI_PROVIDER_CHECK_WAIT_MS}, also when no worker has taken the job, and when the settings were
   * saved again and again meanwhile. `versionNow` is asked before each job and before its outcome is
   * taken, and throws when there is nothing to check.
   */
  async run(
    workspaceId: string,
    versionNow: () => Promise<string>,
  ): Promise<AiProviderCheckErrorCode | null> {
    const waitUntil = Date.now() + AI_PROVIDER_CHECK_WAIT_MS;
    const signal = AbortSignal.timeout(AI_PROVIDER_CHECK_WAIT_MS);
    try {
      const outcome = await untilAborted(
        signal,
        this.outcomeOf(workspaceId, versionNow, waitUntil, signal),
      );
      return outcome === 'ok' ? null : outcome;
    } catch (error) {
      if (signal.aborted) return 'ai.provider_timeout';
      throw error;
    }
  }

  private async outcomeOf(
    workspaceId: string,
    versionNow: () => Promise<string>,
    waitUntil: number,
    signal: AbortSignal,
  ): Promise<Exclude<AiProviderCheckOutcome, 'unsent'>> {
    const versions = new Set<string>();
    for (;;) {
      const version = await versionNow();
      if (versions.add(version).size > MAX_VERSIONS) return 'ai.provider_timeout';
      // Left behind by `run`: nobody waits for another job.
      signal.throwIfAborted();
      const { id } = await this.queued(
        this.queue.add(
          AI_PROVIDER_CHECK_JOB,
          { workspaceId, version, waitUntil },
          checkJobOptions(workspaceId),
        ),
      );
      const job = id === undefined ? undefined : await this.ended(id, signal);
      // Else it was the job of somebody who asked earlier, for other settings or with no time left.
      if (job?.data.version === version && job.returnvalue !== 'unsent') {
        // Saved since: what was found is about other settings than the stored ones.
        if ((await versionNow()) === version) {
          if (job.failedReason) throw apiError(503, 'service.unavailable');
          return job.returnvalue;
        }
      }
      await pause(signal);
    }
  }

  /** The job once it is over; undefined when it is gone. */
  private async ended(
    id: string,
    signal: AbortSignal,
  ): Promise<Job<AiProviderCheckJob, AiProviderCheckOutcome> | undefined> {
    for (;;) {
      const job = await this.queued(this.queue.getJob(id));
      if (!job || job.finishedOn !== undefined) return job;
      await pause(signal);
    }
  }

  /** Without Redis nobody knows how the check goes. */
  private async queued<T>(command: Promise<T>): Promise<T> {
    try {
      return await command;
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.logger.warn(`A check of an AI provider was not queued or not read (${why})`);
      throw apiError(503, 'service.unavailable');
    }
  }
}

async function pause(signal: AbortSignal): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  signal.throwIfAborted();
}

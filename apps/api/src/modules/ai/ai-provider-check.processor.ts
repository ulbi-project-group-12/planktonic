import { Processor } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { AiOwnProviders } from './ai-own-provider.js';
import type { AiProviderCheckJob, AiProviderCheckOutcome } from './ai-provider-check.js';
import { untilAborted } from './until-aborted.js';

/**
 * Worker side of a check of the own AI provider of a workspace (UL-1125). A queue of its own, so that it
 * waits behind no long request and takes the place of none; one job for each workspace at a time, each
 * over within the wait of the owner. One that is delivered late, or again after a crash, sends nothing.
 *
 * A provider of `WorkerModule` only (through `AiWorkerModule`).
 */
@Processor(QUEUES.aiProviderCheck, { concurrency: 10 })
export class AiProviderCheckProcessor extends QueueProcessor {
  constructor(private readonly providers: AiOwnProviders) {
    super();
  }

  async process({ data }: Pick<Job<AiProviderCheckJob>, 'data'>): Promise<AiProviderCheckOutcome> {
    const signal = AbortSignal.timeout(Math.max(0, data.waitUntil - Date.now()));
    try {
      // The call has a limit of its own; this one is for a database that does not answer.
      return await untilAborted(signal, this.providers.check(data));
    } catch (error) {
      if (signal.aborted) return 'unsent';
      throw error;
    }
  }
}

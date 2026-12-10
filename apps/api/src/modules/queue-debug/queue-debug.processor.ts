import { Processor } from '@nestjs/bullmq';
import { Inject } from '@nestjs/common';
import type { Job } from 'bullmq';
import { INSTANCE_ID } from '../../core/instance/instance-id.provider.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import type { DebugPingJob, DebugPingResult } from './queue-debug.service.js';

/**
 * Worker side of the diagnostic queue (UL-254): logs the job and returns the worker's instance id.
 * A provider of `WorkerModule` only, so the api never runs it.
 */
@Processor(QUEUES.debugPing)
export class QueueDebugProcessor extends QueueProcessor {
  constructor(@Inject(INSTANCE_ID) private readonly instanceId: string) {
    super();
  }

  process(job: Job<DebugPingJob, DebugPingResult>): Promise<DebugPingResult> {
    this.logger.log(
      `Processed ${QUEUES.debugPing} job ${String(job.id)} from ${job.data.requestedBy} on ${this.instanceId}`,
    );
    return Promise.resolve({ processedBy: this.instanceId });
  }
}

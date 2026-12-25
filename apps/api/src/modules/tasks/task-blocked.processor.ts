import { Processor } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import type { TaskBlockedPayload } from '../../core/outbox/outbox-events.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';

export interface TaskBlockedResult {
  dedupeKey: string;
}

/**
 * The `task.blocked` queue (UL-305): for now only logs the block, never the title. The in-app and
 * Telegram notification arrives with UL-345 and must stay idempotent: the outbox delivers at least
 * once, so a job can run twice; `job.id` (the outbox id) is the key to deduplicate on. A provider
 * of `WorkerModule` only.
 */
@Processor(QUEUES.taskBlocked)
export class TaskBlockedProcessor extends QueueProcessor {
  process(job: Job<TaskBlockedPayload, TaskBlockedResult>): Promise<TaskBlockedResult> {
    const { task, assignee, blockedBy, dedupeKey } = job.data;
    this.logger.log(
      `Task ${task.key} of ${assignee.id} blocked by ${blockedBy.id} (job ${String(job.id)}, ${dedupeKey})`,
    );
    return Promise.resolve({ dedupeKey });
  }
}

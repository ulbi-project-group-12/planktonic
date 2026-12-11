import { Processor } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import type { TaskAssignedPayload } from '../../core/outbox/outbox-events.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';

export interface TaskAssignedResult {
  dedupeKey: string;
}

/**
 * The `task.assigned` queue (UL-292): for now only logs the assignment. The real recipient — the
 * in-app and Telegram notification — arrives with UL-345 and must stay idempotent: the outbox
 * delivers at least once, so a job can run twice; `job.id` (the outbox id) and `dedupeKey` are the
 * keys to deduplicate on. A provider of `WorkerModule` only.
 */
@Processor(QUEUES.taskAssigned)
export class TaskAssignedProcessor extends QueueProcessor {
  process(job: Job<TaskAssignedPayload, TaskAssignedResult>): Promise<TaskAssignedResult> {
    const { task, assignee, assignedBy, dedupeKey } = job.data;
    this.logger.log(
      `Task ${task.key} assigned to ${assignee.id} by ${assignedBy.id} (job ${String(job.id)}, ${dedupeKey})`,
    );
    return Promise.resolve({ dedupeKey });
  }
}

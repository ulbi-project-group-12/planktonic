import { Processor } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import type { TaskDueSoonPayload } from '../../core/outbox/outbox-events.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';

export interface TaskDueSoonResult {
  dedupeKey: string;
}

/**
 * The `task.due_soon` queue (UL-309): for now only logs the event. The notification arrives with
 * UL-345 and must stay idempotent: the outbox delivers at least once, so a job can run twice;
 * `dedupeKey` per assignee is the key to deduplicate on. An event can also be older than the task
 * (a change right after the scan, a queue that waited for a worker): UL-345 must read the task
 * again and skip one that is done, reassigned, no longer due then or already overdue, and a
 * deactivated assignee. A provider of `WorkerModule` only.
 */
@Processor(QUEUES.taskDueSoon)
export class TaskDueSoonProcessor extends QueueProcessor {
  process(job: Job<TaskDueSoonPayload, TaskDueSoonResult>): Promise<TaskDueSoonResult> {
    const { task, assignee, dueAt, dedupeKey } = job.data;
    this.logger.log(
      `Task ${task.key} of ${assignee.id} is due at ${dueAt} (job ${String(job.id)}, ${dedupeKey})`,
    );
    return Promise.resolve({ dedupeKey });
  }
}

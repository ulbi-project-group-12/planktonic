import { Processor } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import type { TaskAssignedPayload } from '../../core/outbox/outbox-events.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import {
  outboxEventId,
  type TaskNotificationResult,
  TaskNotifierService,
} from './task-notifier.service.js';

/**
 * The `task.assigned` queue (UL-292): tells the new assignee (UL-345), unless they assigned
 * themselves (rule A1) or the task has moved on. One row per event, so a task handed back to the
 * same person is news again. A provider of `WorkerModule` only.
 */
@Processor(QUEUES.taskAssigned)
export class TaskAssignedProcessor extends QueueProcessor {
  constructor(private readonly notifier: TaskNotifierService) {
    super();
  }

  async process(
    job: Job<TaskAssignedPayload, TaskNotificationResult>,
  ): Promise<TaskNotificationResult> {
    const { task, assignee, previousAssignee, assignedBy } = job.data;
    return this.notifier.notify({
      type: 'task_assigned',
      task,
      assigneeId: assignee.id,
      actorId: assignedBy.id,
      dedupeKey: `assign:${task.id}:${assignee.id}:${outboxEventId(job)}`,
      payload: () => ({ previousAssigneeId: previousAssignee?.id ?? null }),
    });
  }
}

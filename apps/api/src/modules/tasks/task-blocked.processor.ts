import { Processor } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import type { TaskBlockedPayload } from '../../core/outbox/outbox-events.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import {
  outboxEventId,
  type TaskNotificationResult,
  TaskNotifierService,
} from './task-notifier.service.js';

/**
 * The `task.blocked` queue (UL-305): tells the assignee (UL-345) while the task is still blocked.
 * Each block is its own event and its own row. The reason is in neither: it is read on the card.
 * A provider of `WorkerModule` only.
 */
@Processor(QUEUES.taskBlocked)
export class TaskBlockedProcessor extends QueueProcessor {
  constructor(private readonly notifier: TaskNotifierService) {
    super();
  }

  async process(
    job: Job<TaskBlockedPayload, TaskNotificationResult>,
  ): Promise<TaskNotificationResult> {
    const { task, assignee, blockedBy } = job.data;
    return this.notifier.notify({
      type: 'task_blocked',
      task,
      assigneeId: assignee.id,
      actorId: blockedBy.id,
      dedupeKey: `block:${task.id}:${outboxEventId(job)}`,
      outdated: ({ blocked }) => (blocked ? null : 'not_blocked'),
    });
  }
}

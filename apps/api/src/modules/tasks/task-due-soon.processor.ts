import { Processor } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import type { TaskDueSoonPayload } from '../../core/outbox/outbox-events.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import {
  type TaskNotificationResult,
  type TaskSkipReason,
  TaskNotifierService,
} from './task-notifier.service.js';
import type { NotifiedTask } from './task-notifier.repository.js';

/** The event tells of a deadline that is still ahead, of a task that is still open. */
function outdated({ done, dueAt }: NotifiedTask, announced: string): TaskSkipReason | null {
  if (done) return 'task_done';
  if (dueAt?.getTime() !== Date.parse(announced)) return 'deadline_changed';
  return dueAt.getTime() <= Date.now() ? 'overdue' : null;
}

/**
 * The `task.due_soon` queue (UL-309): tells the assignee of a near deadline (UL-345). The event's
 * own key names the task and the UTC date of the deadline, so one person hears of it once. A
 * provider of `WorkerModule` only.
 */
@Processor(QUEUES.taskDueSoon)
export class TaskDueSoonProcessor extends QueueProcessor {
  constructor(private readonly notifier: TaskNotifierService) {
    super();
  }

  async process(
    job: Job<TaskDueSoonPayload, TaskNotificationResult>,
  ): Promise<TaskNotificationResult> {
    const { task, assignee, dueAt, dedupeKey } = job.data;
    return this.notifier.notify({
      type: 'task_due_soon',
      task,
      assigneeId: assignee.id,
      actorId: null,
      dedupeKey,
      payload: { dueAt },
      outdated: (current) => outdated(current, dueAt),
    });
  }
}

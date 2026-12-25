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

const utcDate = (at: Date) => at.toISOString().slice(0, 10);

/**
 * The event tells of a deadline that is still ahead, of a task that is still open. A deadline moved
 * within its UTC day counts as the same one, as in the event's key: the scan announces a day once,
 * so a skip here would lose the notice.
 */
function outdated({ done, dueAt }: NotifiedTask, announced: string): TaskSkipReason | null {
  if (done) return 'task_done';
  if (dueAt === null || utcDate(dueAt) !== utcDate(new Date(announced))) return 'deadline_changed';
  return dueAt.getTime() <= Date.now() ? 'overdue' : null;
}

/**
 * The `task.due_soon` queue (UL-309): tells the assignee of a near deadline (UL-345). The event's
 * own key names the task and the UTC date of the deadline, so one person hears of it once. The row
 * keeps the deadline the task has now. A provider of `WorkerModule` only.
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
      payload: (current) => ({ dueAt: (current.dueAt ?? new Date(dueAt)).toISOString() }),
      outdated: (current) => outdated(current, dueAt),
    });
  }
}

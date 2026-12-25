import { Injectable, Logger } from '@nestjs/common';
import type { NotificationType } from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { NotificationEventsService } from '../notifications/notification-events.service.js';
import { NotificationService, type NotifyOutcome } from '../notifications/notification.service.js';
import { type NotifiedTask, TaskNotifierRepository } from './task-notifier.repository.js';

/** Why an event that was true when it was written notifies nobody now. */
export type TaskSkipReason =
  | 'task_gone'
  | 'not_assignee'
  | 'no_access'
  | 'not_blocked'
  | 'task_done'
  | 'deadline_changed'
  | 'overdue';

/** A job's return value, which BullMQ keeps in Redis: ids only, never the title. */
export type TaskNotificationResult =
  | { outcome: NotifyOutcome; dedupeKey: string }
  | { outcome: 'skipped'; reason: TaskSkipReason; dedupeKey: string };

export interface TaskNotificationEvent {
  type: Extract<NotificationType, 'task_assigned' | 'task_blocked' | 'task_due_soon'>;
  task: { id: string; key: string };
  assigneeId: string;
  /** Who did it; `null` for the scheduler. */
  actorId: string | null;
  dedupeKey: string;
  /** The type's own payload fields, next to `taskId` and `projectId`, from the task as it is now. */
  payload?: (task: NotifiedTask) => Prisma.InputJsonObject;
  /** The type's own reason to stay silent, from the task as it is now. */
  outdated?: (task: NotifiedTask) => TaskSkipReason | null;
}

/** The id of the outbox row that carried the event: the `<eventId>` of a dedupe key. */
export function outboxEventId(job: { id?: string }): string {
  // Never a clock or a random value instead: a retry must compute the same key.
  if (job.id === undefined) throw new Error('A task event job has no id to make its key of');
  return job.id;
}

/**
 * From a task event to the assignee's notification (UL-345), the same way for all three types.
 *
 * An event can wait in its queue while the task changes, so the task and the person are read again
 * first: only the current assignee is told, and only while they may read the task
 * (`project.task.read`, which a deactivated account never may). A skip is final, not an error.
 *
 * Safe to run again: whatever throws here fails the job before or instead of the row, BullMQ
 * retries it (`OUTBOX_EVENTS` options), and the dedupe key absorbs a row that was written after
 * all. The live event is best effort and never fails the job.
 */
@Injectable()
export class TaskNotifierService {
  private readonly logger = new Logger(TaskNotifierService.name);

  constructor(
    private readonly tasks: TaskNotifierRepository,
    private readonly access: AccessService,
    private readonly notifications: NotificationService,
    private readonly events: NotificationEventsService,
  ) {}

  async notify(event: TaskNotificationEvent): Promise<TaskNotificationResult> {
    const { type, assigneeId, actorId, dedupeKey } = event;
    const checked = await this.check(event);
    if ('reason' in checked) {
      this.log(event, `skipped: ${checked.reason}`);
      return { outcome: 'skipped', reason: checked.reason, dedupeKey };
    }
    const { projectId, workspaceId } = checked.task;
    // No `channelId`: a task notification is never muted by a channel or project level (rule A4).
    const outcome = await this.notifications.notify({
      userId: assigneeId,
      actorId,
      workspaceId,
      type,
      entityType: 'TASK',
      entityId: event.task.id,
      payload: { taskId: event.task.id, projectId, ...event.payload?.(checked.task) },
      dedupeKey,
    });
    if (outcome === 'created') await this.events.publishNew([{ userId: assigneeId, dedupeKey }]);
    this.log(event, outcome);
    return { outcome, dedupeKey };
  }

  private async check({
    task: { id },
    assigneeId,
    outdated,
  }: TaskNotificationEvent): Promise<{ task: NotifiedTask } | { reason: TaskSkipReason }> {
    const task = await this.tasks.findTask(id);
    if (task === null) return { reason: 'task_gone' };
    if (task.assigneeId !== assigneeId) return { reason: 'not_assignee' };
    const reason = outdated?.(task) ?? null;
    if (reason !== null) return { reason };
    const { workspaceId, projectId } = task;
    const readable = await this.access.can({ id: assigneeId }, 'project.task.read', {
      workspaceId,
      projectId,
    });
    return readable ? { task } : { reason: 'no_access' };
  }

  private log({ type, task, assigneeId, dedupeKey }: TaskNotificationEvent, result: string): void {
    this.logger.log(`${type} of ${task.key} for ${assigneeId} ${result} (${dedupeKey})`);
  }
}

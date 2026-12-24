import { InjectQueue, Processor } from '@nestjs/bullmq';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { registerWithRetry } from '../../core/queue/register-with-retry.js';
import { TaskDeadlineRepository } from './task-deadline.repository.js';

/** The repeatable job; the only one of this queue. */
export const TASK_DEADLINE_JOB = 'scan';
export const TASK_DEADLINE_SCHEDULER_ID = 'tasks-deadline';
export const TASK_DEADLINE_EVERY_MS = 60 * 60_000;
/** Most tasks one transaction announces, and most old rows one statement deletes. */
export const TASK_DEADLINE_BATCH = 500;
/** How long a reminder row outlives its deadline's date. */
export const KEEP_DUE_REMINDER_DAYS = 7;

export interface TaskDeadlineResult {
  outcome: 'scanned';
  announced: number;
  deleted: number;
}

/**
 * `tasks.deadline` (UL-309): every hour writes one `task.due_soon` event for each task due within
 * the next 24 hours, for its assignee. A repeated run, a second worker or a restart writes nothing
 * twice: the database key decides (`TaskDeadlineRepository.announceDueSoon`), not BullMQ. After a
 * pause the scan announces only the deadlines still ahead: a passed one is overdue, not near.
 *
 * One attempt: the next hour's run is the retry, and the batches already committed stay.
 *
 * A provider of `WorkerModule` only.
 */
@Processor(QUEUES.tasksDeadline)
export class TaskDeadlineProcessor
  extends QueueProcessor
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private stopRegistering: (() => void) | undefined;

  constructor(
    private readonly deadlines: TaskDeadlineRepository,
    @InjectQueue(QUEUES.tasksDeadline) private readonly queue: Queue,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    // Every worker upserts the same id, so there is one scheduler. Not awaited: while Redis is
    // unreachable the worker's connection waits for it, and startup must not wait with it.
    this.stopRegistering = registerWithRetry(
      () =>
        this.queue.upsertJobScheduler(
          TASK_DEADLINE_SCHEDULER_ID,
          { every: TASK_DEADLINE_EVERY_MS },
          { name: TASK_DEADLINE_JOB },
        ),
      (error) => {
        this.logger.error(
          `Could not schedule the task deadline scan, will retry: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
  }

  onModuleDestroy(): void {
    this.stopRegistering?.();
  }

  async process(): Promise<TaskDeadlineResult> {
    let announced = 0;
    for (;;) {
      const batch = await this.deadlines.announceDueSoon(TASK_DEADLINE_BATCH);
      announced += batch.announced;
      // `found`, not `announced`: a full batch that another worker took leaves more behind it.
      if (batch.found < TASK_DEADLINE_BATCH) break;
    }
    let deleted = 0;
    for (;;) {
      const batch = await this.deadlines.deleteOldReminders(
        KEEP_DUE_REMINDER_DAYS,
        TASK_DEADLINE_BATCH,
      );
      deleted += batch;
      if (batch < TASK_DEADLINE_BATCH) break;
    }
    return { outcome: 'scanned', announced, deleted };
  }
}

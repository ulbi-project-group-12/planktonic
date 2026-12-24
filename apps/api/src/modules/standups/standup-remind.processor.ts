import { InjectQueue, Processor } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import type { StandupReminderNotificationPayloadInput } from '@app/contracts';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import {
  type CommittedNotification,
  NotificationEventsService,
} from '../notifications/notification-events.service.js';
import { NotificationService } from '../notifications/notification.service.js';
import {
  StandupRunRepository,
  type OpenedRun,
  type OpenRunResult,
} from './standup-run.repository.js';
import {
  scheduledAt,
  type StandupRemindJob,
  standupLocalDate,
  standupSchedulerId,
} from './standup-schedule.js';

/**
 * Worker side of `standup.remind` (UL-371): opens the standup day of a configuration at its
 * scheduled local time and reminds the project's members (UL-372). Idempotent: running the same
 * job twice, or two jobs for one day, leaves one run, one thread and one reminder per person (the
 * database's unique indexes decide, see StandupRunRepository and `notify()`).
 *
 * The thread root reaches open clients on their next catch-up: the worker has no Socket.IO
 * publisher yet (RealtimePublisher, "a future worker to a Redis relay").
 */
@Processor(QUEUES.standupRemind)
export class StandupRemindProcessor extends QueueProcessor {
  constructor(
    private readonly runs: StandupRunRepository,
    private readonly notifications: NotificationService,
    private readonly events: NotificationEventsService,
    @InjectQueue(QUEUES.standupRemind) private readonly queue: Queue<StandupRemindJob>,
  ) {
    super();
  }

  async process(job: Job<StandupRemindJob>): Promise<OpenRunResult> {
    const { configId } = job.data;
    const result = await this.runs.openRun(configId, scheduledAt(job));
    switch (result.status) {
      case 'created':
        this.logger.log(
          `Standup ${configId} opened ${result.localDate}: run ${result.runId}, thread ${result.messageId}`,
        );
        await this.remind(configId, result);
        break;
      case 'exists':
        // Also here: a job that died after opening the day finishes the reminders on its retry.
        this.logger.log(`Standup ${configId} already open: ${result.localDate}`);
        await this.remind(configId, result);
        break;
      case 'config_missing':
        // The settings are gone with their project or channel: nothing will remove the
        // scheduler but this. A disabled config is left alone: its save already removed it, and
        // removing here could race with a save that switches it back on.
        await this.queue.removeJobScheduler(standupSchedulerId(configId));
        this.logger.log(`Standup ${configId} no longer exists: scheduler removed`);
        break;
      default:
        this.logger.log(`Standup ${configId} skipped: ${result.status}`);
    }
    return result;
  }

  /** One `standup_reminder` per member; one failure does not cost the others theirs. */
  private async remind(configId: string, run: OpenedRun): Promise<void> {
    const { runId, localDate, projectId, workspaceId } = run;
    // A job overdue after a long worker outage still opens its day, but nobody is asked to fill
    // in a day that has already ended in the standup's time zone.
    if (standupLocalDate(new Date(), run.tz) > localDate) {
      this.logger.log(`Standup ${configId}: ${localDate} is over, no reminders`);
      return;
    }
    const payload: StandupReminderNotificationPayloadInput = {
      configId,
      runId,
      projectId,
      localDate,
      workspaceSlug: run.workspaceSlug,
      projectKey: run.projectKey,
    };
    const recipients = await this.runs.listReminderRecipients(projectId, workspaceId);
    const failures: unknown[] = [];
    const committed: CommittedNotification[] = [];
    for (const userId of recipients) {
      const dedupeKey = `remind:${configId}:${localDate}:${userId}`;
      try {
        // No `channelId` for notify(): a reminder is never muted by a channel level (rule A4).
        const outcome = await this.notifications.notify({
          userId,
          actorId: null,
          workspaceId,
          type: 'standup_reminder',
          entityType: 'STANDUP_RUN',
          entityId: runId,
          payload,
          dedupeKey,
        });
        if (outcome === 'created') committed.push({ userId, dedupeKey });
      } catch (error) {
        failures.push(error);
      }
    }
    // The written ones committed each on its own, so they are announced even when others failed:
    // the retry dedupes them in the database, and nothing announces them twice (UL-342).
    await this.events.publishNew(committed);
    if (failures.length > 0) {
      // The job is retried; the dedupe key keeps the ones already written from repeating.
      throw new AggregateError(
        failures,
        `Standup ${configId}: ${String(failures.length)} of ${String(recipients.length)} reminders failed`,
      );
    }
  }
}

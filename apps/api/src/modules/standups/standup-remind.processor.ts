import { InjectQueue, Processor } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { StandupRunRepository, type OpenRunResult } from './standup-run.repository.js';
import { scheduledAt, type StandupRemindJob, standupSchedulerId } from './standup-schedule.js';

/**
 * Worker side of `standup.remind` (UL-371): opens the standup day of a configuration at its
 * scheduled local time. Idempotent: running the same job twice, or two jobs for one day, leaves
 * one run and one thread (the database's unique index decides, see StandupRunRepository).
 *
 * The thread root reaches open clients on their next catch-up: the worker has no Socket.IO
 * publisher yet (RealtimePublisher, "a future worker to a Redis relay").
 */
@Processor(QUEUES.standupRemind)
export class StandupRemindProcessor extends QueueProcessor {
  constructor(
    private readonly runs: StandupRunRepository,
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
}

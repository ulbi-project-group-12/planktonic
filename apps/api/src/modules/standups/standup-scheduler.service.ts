import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';
import {
  STANDUP_REMIND_JOB,
  type StandupRemindJob,
  standupRepeatOptions,
  standupSchedulerId,
} from './standup-schedule.js';

export interface ScheduledConfig {
  id: string;
  enabled: boolean;
  localTime: string;
  days: number[];
  tz: string;
}

/**
 * Keeps BullMQ's Job Scheduler in step with a saved configuration (UL-371): an enabled one has
 * exactly one scheduler, `standup:<id>`, a disabled one has none. Called after the settings
 * commit; a lost call is repaired by the next save, and the processor drops the scheduler of a
 * configuration that no longer exists or is switched off.
 */
@Injectable()
export class StandupSchedulerService {
  constructor(@InjectQueue(QUEUES.standupRemind) private readonly queue: Queue<StandupRemindJob>) {}

  async sync(config: ScheduledConfig): Promise<void> {
    const id = standupSchedulerId(config.id);
    if (!config.enabled) {
      await this.queue.removeJobScheduler(id);
      return;
    }
    await this.queue.upsertJobScheduler(id, standupRepeatOptions(config), {
      name: STANDUP_REMIND_JOB,
      data: { configId: config.id },
    });
  }
}

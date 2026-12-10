import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';
import {
  STANDUP_REMIND_JOB,
  STANDUP_REMIND_JOB_OPTIONS,
  type StandupRemindJob,
  standupRepeatOptions,
  standupSchedulerId,
} from './standup-schedule.js';
import { type ScheduledConfig, StandupScheduleRepository } from './standup-schedule.repository.js';

const SCHEDULER_PREFIX = 'standup:';

/**
 * Keeps BullMQ's Job Scheduler in step with the saved configurations (UL-371): an enabled one has
 * exactly one scheduler, `standup:<id>`, a disabled or deleted one has none.
 *
 * Every sync reads the configuration as it is now rather than taking the caller's copy, so two
 * concurrent saves whose syncs land in the opposite order still leave the last saved schedule.
 * A sync that failed (Redis down) is repaired by the next save or by `reconcile`, which the worker
 * runs at startup.
 */
@Injectable()
export class StandupSchedulerService {
  constructor(
    private readonly configs: StandupScheduleRepository,
    @InjectQueue(QUEUES.standupRemind) private readonly queue: Queue<StandupRemindJob>,
  ) {}

  async sync(configId: string): Promise<void> {
    const config = await this.configs.findSchedule(configId);
    await this.apply(configId, config);
  }

  /**
   * Every enabled configuration gets its scheduler (upsert is idempotent), and every `standup:*`
   * scheduler without an enabled configuration is removed. Returns how many of each.
   */
  async reconcile(): Promise<{ upserted: number; removed: number }> {
    const enabled = await this.configs.listEnabledSchedules();
    for (const config of enabled) await this.apply(config.id, config);
    const wanted = new Set(enabled.map((config) => standupSchedulerId(config.id)));
    let removed = 0;
    for (const scheduler of await this.queue.getJobSchedulers()) {
      if (scheduler.key.startsWith(SCHEDULER_PREFIX) && !wanted.has(scheduler.key)) {
        await this.queue.removeJobScheduler(scheduler.key);
        removed += 1;
      }
    }
    return { upserted: enabled.length, removed };
  }

  private async apply(configId: string, config: ScheduledConfig | null): Promise<void> {
    const id = standupSchedulerId(configId);
    if (!config?.enabled) {
      await this.queue.removeJobScheduler(id);
      return;
    }
    await this.queue.upsertJobScheduler(id, standupRepeatOptions(config), {
      name: STANDUP_REMIND_JOB,
      data: { configId },
      opts: STANDUP_REMIND_JOB_OPTIONS,
    });
  }
}

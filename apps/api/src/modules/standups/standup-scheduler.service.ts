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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Keeps BullMQ's Job Scheduler in step with the saved configurations (UL-371): an enabled one has
 * exactly one scheduler, `standup:<id>`, a disabled or deleted one has none.
 *
 * Every change reads the configuration as it is now, under a per-configuration advisory lock held
 * until Redis is updated (`StandupScheduleRepository.withLockedSchedule`): two concurrent saves,
 * or a save and a reconcile, are applied one after the other, each from the state the previous
 * one left, so the scheduler always ends as the last commit says. A sync that failed (Redis
 * down) is repaired by `reconcile`, which the worker runs at startup and then periodically.
 */
@Injectable()
export class StandupSchedulerService {
  constructor(
    private readonly configs: StandupScheduleRepository,
    @InjectQueue(QUEUES.standupRemind) private readonly queue: Queue<StandupRemindJob>,
  ) {}

  async sync(configId: string): Promise<boolean> {
    return this.configs.withLockedSchedule(configId, async (config) => {
      await this.apply(configId, config);
      return config?.enabled === true;
    });
  }

  /**
   * Every enabled configuration gets its scheduler (upsert is idempotent), and every `standup:*`
   * scheduler without an enabled configuration is removed. Returns how many of each.
   */
  async reconcile(): Promise<{ upserted: number; removed: number }> {
    const enabled = await this.configs.listEnabledSchedules();
    let upserted = 0;
    for (const config of enabled) {
      if (await this.sync(config.id)) upserted += 1;
    }
    const listed = new Set(enabled.map((config) => standupSchedulerId(config.id)));
    let removed = 0;
    for (const scheduler of await this.queue.getJobSchedulers()) {
      if (!scheduler.key.startsWith(SCHEDULER_PREFIX) || listed.has(scheduler.key)) continue;
      const configId = scheduler.key.slice(SCHEDULER_PREFIX.length);
      if (!UUID.test(configId)) {
        await this.queue.removeJobScheduler(scheduler.key);
        removed += 1;
        continue;
      }
      // Not in the list read above, but a save may have switched it on since: the locked sync
      // decides from the settings as they are now, never from that earlier list.
      if (!(await this.sync(configId))) removed += 1;
    }
    return { upserted, removed };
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

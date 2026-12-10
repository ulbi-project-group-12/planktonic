import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { StandupSchedulerService } from './standup-scheduler.service.js';
import type { StandupRemindJob } from './standup-schedule.js';

function service() {
  const queue = {
    upsertJobScheduler: vi.fn().mockResolvedValue(undefined),
    removeJobScheduler: vi.fn().mockResolvedValue(true),
  };
  return {
    queue,
    scheduler: new StandupSchedulerService(queue as unknown as Queue<StandupRemindJob>),
  };
}

const config = {
  id: '019a8f00-0000-7000-8000-000000000001',
  enabled: true,
  localTime: '10:00',
  days: [1, 2, 3, 4, 5],
  tz: 'Europe/Moscow',
};

describe('StandupSchedulerService (UL-371)', () => {
  it('upserts one scheduler under the configuration id for every save', async () => {
    const { queue, scheduler } = service();
    await scheduler.sync(config);
    await scheduler.sync({ ...config, localTime: '11:30' });
    await scheduler.sync({ ...config, days: [1] });

    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(3);
    const ids = new Set(queue.upsertJobScheduler.mock.calls.map(([id]) => id as string));
    expect(ids).toEqual(new Set([`standup:${config.id}`]));
    expect(queue.upsertJobScheduler).toHaveBeenLastCalledWith(
      `standup:${config.id}`,
      { pattern: '0 10 * * 1', tz: 'Europe/Moscow' },
      { name: 'remind', data: { configId: config.id } },
    );
  });

  it('removes the scheduler when the standup is switched off', async () => {
    const { queue, scheduler } = service();
    await scheduler.sync({ ...config, enabled: false });
    expect(queue.removeJobScheduler).toHaveBeenCalledWith(`standup:${config.id}`);
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });
});

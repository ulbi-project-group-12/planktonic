import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { StandupSchedulerService } from './standup-scheduler.service.js';
import type { StandupRemindJob } from './standup-schedule.js';
import type { StandupScheduleRepository } from './standup-schedule.repository.js';

const config = {
  id: '019a8f00-0000-7000-8000-000000000001',
  enabled: true,
  localTime: '10:00',
  days: [1, 2, 3, 4, 5],
  tz: 'Europe/Moscow',
};

function service(
  rows: {
    current?: typeof config | null;
    enabled?: (typeof config)[];
    /** The settings as the locked read sees them, by id; defaults to `current` (or `config`). */
    byId?: Record<string, typeof config | null>;
  } = {},
) {
  const queue = {
    upsertJobScheduler: vi.fn().mockResolvedValue(undefined),
    removeJobScheduler: vi.fn().mockResolvedValue(true),
    getJobSchedulers: vi.fn().mockResolvedValue([]),
  };
  const configs = {
    withLockedSchedule: vi.fn(
      async (id: string, apply: (row: typeof config | null) => Promise<unknown>) =>
        apply(
          rows.byId && id in rows.byId
            ? (rows.byId[id] ?? null)
            : rows.current === undefined
              ? config
              : rows.current,
        ),
    ),
    listEnabledSchedules: vi.fn().mockResolvedValue(rows.enabled ?? []),
  };
  const scheduler = new StandupSchedulerService(
    configs as unknown as StandupScheduleRepository,
    queue as unknown as Queue<StandupRemindJob>,
  );
  return { queue, configs, scheduler };
}

describe('StandupSchedulerService (UL-371)', () => {
  it('upserts one scheduler under the configuration id from the stored settings, with retries', async () => {
    const { queue, scheduler } = service({ current: { ...config, days: [1] } });
    await scheduler.sync(config.id);
    await scheduler.sync(config.id);
    await scheduler.sync(config.id);

    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(3);
    const ids = new Set(queue.upsertJobScheduler.mock.calls.map(([id]) => id as string));
    expect(ids).toEqual(new Set([`standup:${config.id}`]));
    expect(queue.upsertJobScheduler).toHaveBeenLastCalledWith(
      `standup:${config.id}`,
      { pattern: '0 10 * * 1', tz: 'Europe/Moscow' },
      {
        name: 'remind',
        data: { configId: config.id },
        opts: { attempts: 5, backoff: { type: 'exponential', delay: 5_000 } },
      },
    );
  });

  it('removes the scheduler of a switched-off or deleted standup', async () => {
    const off = service({ current: { ...config, enabled: false } });
    await off.scheduler.sync(config.id);
    expect(off.queue.removeJobScheduler).toHaveBeenCalledWith(`standup:${config.id}`);
    expect(off.queue.upsertJobScheduler).not.toHaveBeenCalled();

    const gone = service({ current: null });
    await gone.scheduler.sync(config.id);
    expect(gone.queue.removeJobScheduler).toHaveBeenCalledWith(`standup:${config.id}`);
  });

  it('reconciles: every enabled standup scheduled, stray standup schedulers removed', async () => {
    const other = { ...config, id: '019a8f00-0000-7000-8000-000000000002' };
    const dead = '019a8f00-0000-7000-8000-00000000dead';
    const { queue, scheduler } = service({ enabled: [config, other], byId: { [dead]: null } });
    queue.getJobSchedulers.mockResolvedValue([
      { key: `standup:${config.id}` },
      { key: 'standup:019a8f00-0000-7000-8000-00000000dead' },
      { key: 'something-else' },
    ]);

    await expect(scheduler.reconcile()).resolves.toEqual({ upserted: 2, removed: 1 });
    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(2);
    expect(queue.removeJobScheduler).toHaveBeenCalledExactlyOnceWith(
      'standup:019a8f00-0000-7000-8000-00000000dead',
    );
  });

  it('keeps a scheduler whose standup was switched on after the reconcile listed the enabled ones', async () => {
    const late = { ...config, id: '019a8f00-0000-7000-8000-000000000003' };
    const { queue, configs, scheduler } = service({ enabled: [], byId: { [late.id]: late } });
    queue.getJobSchedulers.mockResolvedValue([{ key: `standup:${late.id}` }]);

    await expect(scheduler.reconcile()).resolves.toEqual({ upserted: 0, removed: 0 });
    expect(configs.withLockedSchedule).toHaveBeenCalledWith(late.id, expect.any(Function));
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      `standup:${late.id}`,
      expect.anything(),
      expect.anything(),
    );
  });

  it('removes a stray scheduler whose key is not a configuration id without reading anything', async () => {
    const { queue, configs, scheduler } = service();
    queue.getJobSchedulers.mockResolvedValue([{ key: 'standup:not-an-id' }]);

    await expect(scheduler.reconcile()).resolves.toEqual({ upserted: 0, removed: 1 });
    expect(configs.withLockedSchedule).not.toHaveBeenCalled();
    expect(queue.removeJobScheduler).toHaveBeenCalledExactlyOnceWith('standup:not-an-id');
  });
});

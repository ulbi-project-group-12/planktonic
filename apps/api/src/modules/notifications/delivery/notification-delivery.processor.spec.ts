// Which notifications get a Telegram delivery, and what the sweep repairs (UL-356), with fakes.
import { Logger } from '@nestjs/common';
import type { Job, JobsOptions, Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TelegramSender } from '../../telegram/telegram-sender.js';
import type { DeliveryPlan } from '../quiet-time.js';
import {
  DELIVERY_MAX_AGE_MS,
  LONGEST_BACKOFF_MS,
  type QuietSettings,
  type TelegramSendJob,
  telegramJobId,
  telegramJobOptions,
} from './delivery.js';
import { DeliveryScheduleService } from './delivery-schedule.service.js';
import {
  DELIVERY_SWEEP_GRACE_MS,
  DELIVERY_SWEEP_MAX_ROWS,
  DELIVERY_SWEEP_PAGE,
  DELIVERY_SWEEP_RESCHEDULE_MS,
  NotificationDeliveryProcessor,
} from './notification-delivery.processor.js';
import type {
  NotificationDeliveryRepository,
  OverdueDelivery,
} from './notification-delivery.repository.js';

const ID = '0193b3a0-7c1e-7000-8000-000000000030';
const USER = '0193b3a0-7c1e-7000-8000-0000000000b2';

const stored = {
  userId: USER,
  type: 'mention',
  readAt: null as Date | null,
  createdAt: new Date(),
  user: {
    telegramChatId: 1n as bigint | null,
    deactivatedAt: null as Date | null,
    dndUntil: null as Date | null,
    tz: 'UTC',
    workHours: null as unknown,
  },
};

const lost: OverdueDelivery = { notificationId: ID, sendAfter: new Date(0) };

function setup({
  row = stored,
  state = 'PENDING',
  enabled = true,
  overdue = [],
  jobState = 'unknown',
  created = true,
  held = true,
  jobDelay = 0,
  ranAt,
  latest = row?.user,
}: {
  row?: typeof stored | null;
  state?: string;
  enabled?: boolean;
  overdue?: OverdueDelivery[];
  jobState?: string;
  /** False: an earlier run opened the row. */
  created?: boolean;
  held?: boolean;
  jobDelay?: number;
  /** When the last run of the job began. */
  ranAt?: number;
  /** The settings as they are after the job was added. */
  latest?: QuietSettings;
} = {}) {
  const deliveries = {
    findNotification: vi.fn().mockResolvedValue(row),
    open: vi.fn((_id: string, _user: string, { sendAt }: DeliveryPlan) =>
      Promise.resolve({ state, sendAfter: sendAt, created }),
    ),
    findQuietSettings: vi.fn().mockResolvedValue(latest),
    moveHeld: vi.fn((_user: string, from: Date) =>
      Promise.resolve([{ notificationId: ID, sendAfter: held ? from : lost.sendAfter, held }]),
    ),
    failInterrupted: vi.fn().mockResolvedValue(0),
    giveUpOld: vi.fn().mockResolvedValue(0),
    listOverdue: vi.fn<NotificationDeliveryRepository['listOverdue']>((_ms, limit, after) => {
      const from = after === undefined ? 0 : overdue.indexOf(after) + 1;
      return Promise.resolve(overdue.slice(from, from + limit)) as never;
    }),
  };
  const calls: string[] = [];
  const changeDelay = vi.fn().mockResolvedValue(undefined);
  const sends = {
    add: vi.fn((_name: string, data: TelegramSendJob) => {
      calls.push(`add ${data.notificationId}`);
      return Promise.resolve();
    }),
    remove: vi.fn((id: string) => {
      calls.push(`remove ${id}`);
      return Promise.resolve(1);
    }),
    getJobState: vi.fn().mockResolvedValue(jobState),
    getJob: vi.fn().mockResolvedValue({
      delay: jobDelay,
      processedOn: ranAt,
      changeDelay,
      isDelayed: () => Promise.resolve(jobState === 'delayed'),
    }),
  };
  const upsertJobScheduler = vi.fn().mockResolvedValue(undefined);
  const processor = new NotificationDeliveryProcessor(
    deliveries as unknown as NotificationDeliveryRepository,
    { enabled } as TelegramSender,
    new DeliveryScheduleService(
      deliveries as unknown as NotificationDeliveryRepository,
      sends as unknown as Queue<TelegramSendJob>,
      {} as Queue,
    ),
    { upsertJobScheduler } as unknown as Queue,
    sends as unknown as Queue<TelegramSendJob>,
  );
  const run = (name: string) =>
    processor.process({ name, data: { notificationId: ID, userId: USER } } as unknown as Job);
  return { processor, deliveries, sends, calls, changeDelay, upsertJobScheduler, run };
}

beforeEach(() => {
  vi.spyOn(Logger.prototype, 'warn').mockReturnValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a new notification (UL-356)', () => {
  it('opens a delivery and queues one job under the id of the notification', async () => {
    const { deliveries, sends, run } = setup();
    await run('created');
    expect(deliveries.open).toHaveBeenCalledExactlyOnceWith(
      ID,
      USER,
      expect.objectContaining({ external: 'now' }),
    );
    expect(sends.add).toHaveBeenCalledExactlyOnceWith(
      'send',
      { notificationId: ID },
      telegramJobOptions(ID),
    );
    // BullMQ refuses a custom id with a colon, and a kept job would block its id.
    expect(telegramJobOptions(ID)).toMatchObject({
      jobId: `tg-${ID}`,
      attempts: 5,
      removeOnComplete: true,
      removeOnFail: true,
    });
  });

  it('queues the job of a waiting row that exists already, but not of one that is over', async () => {
    const again = setup({ state: 'PENDING' });
    await again.run('created');
    await again.run('created');
    expect(again.sends.add).toHaveBeenCalledTimes(2);
    for (const state of ['SENDING', 'SENT', 'SKIPPED', 'FAILED']) {
      const over = setup({ state });
      await over.run('created');
      expect(over.sends.add).not.toHaveBeenCalled();
    }
  });

  it.each<[string, Parameters<typeof setup>[0]]>([
    ['without a bot', { enabled: false }],
    ['that is gone', { row: null }],
    ['of a type for the center only', { row: { ...stored, type: 'thread_replies' } }],
    ['of a type this worker does not know', { row: { ...stored, type: 'something_new' } }],
    ['that was read already', { row: { ...stored, readAt: new Date() } }],
    [
      'of a person without a chat',
      { row: { ...stored, user: { ...stored.user, telegramChatId: null } } },
    ],
    [
      'of a closed account',
      { row: { ...stored, user: { ...stored.user, deactivatedAt: new Date() } } },
    ],
    [
      'whose event waited for more than a day',
      { row: { ...stored, createdAt: new Date(Date.now() - DELIVERY_MAX_AGE_MS - 1_000) } },
    ],
  ])('leaves no delivery for a notification %s', async (_name, options) => {
    const { deliveries, sends, run } = setup(options);
    await run('created');
    expect(deliveries.open).not.toHaveBeenCalled();
    expect(sends.add).not.toHaveBeenCalled();
  });
});

describe('a new notification in quiet time (UL-358)', () => {
  const weekdays = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };
  const HOUR_MS = 60 * 60_000;

  /** Delivers at `now` and returns when the job runs, as UTC. */
  async function runsAt(now: string, user: Partial<QuietSettings>): Promise<string> {
    vi.useFakeTimers({ now: new Date(now) });
    const row = { ...stored, createdAt: new Date(now), user: { ...stored.user, ...user } };
    const { sends, deliveries, run } = setup({ row });
    await run('created');
    const [, , options] = sends.add.mock.calls[0] as unknown as [string, unknown, JobsOptions];
    const at = new Date(Date.now() + (options.delay ?? 0));
    // The row and the job name the same moment.
    expect(deliveries.open.mock.calls[0]?.[2].sendAt).toEqual(at);
    return at.toISOString();
  }

  it('inside working hours without "do not disturb" the job has no delay', async () => {
    const now = '2026-12-10T10:00:00.000Z';
    await expect(runsAt(now, { workHours: weekdays })).resolves.toBe(now);
  });

  it('during "do not disturb" the job is delayed to its end', async () => {
    const dndUntil = new Date('2026-12-10T12:30:00.000Z');
    await expect(runsAt('2026-12-10T10:00:00.000Z', { dndUntil })).resolves.toBe(
      dndUntil.toISOString(),
    );
  });

  it.each([
    // 23:00 on Thursday in Tokyo is the afternoon in UTC.
    ['Asia/Tokyo', '2026-12-10T14:00:00.000Z', '2026-12-11T00:00:00.000Z'],
    // Friday evening, and Monday morning after the clocks went forward on Sunday: UTC-5, not UTC-6.
    ['America/Chicago', '2027-03-13T01:00:00.000Z', '2027-03-15T14:00:00.000Z'],
    ['Europe/Moscow', '2026-12-11T16:00:00.000Z', '2026-12-14T06:00:00.000Z'],
  ])(
    'outside working hours it is delayed to the next start in the zone %s',
    async (tz, now, at) => {
      await expect(runsAt(now, { tz, workHours: weekdays })).resolves.toBe(at);
    },
  );

  it('"do not disturb" that ends outside working hours waits for the hours', async () => {
    const dndUntil = new Date('2026-12-10T20:00:00.000Z');
    await expect(
      runsAt('2026-12-10T10:00:00.000Z', { dndUntil, workHours: weekdays }),
    ).resolves.toBe('2026-12-11T09:00:00.000Z');
  });

  it('working hours that cannot be read hold nothing', async () => {
    const now = '2026-12-10T22:00:00.000Z';
    await expect(runsAt(now, { workHours: { days: 'all' } })).resolves.toBe(now);
  });

  it('"do not disturb" cleared before the job was added sends at once', async () => {
    const dndUntil = new Date(Date.now() + HOUR_MS);
    const row = { ...stored, user: { ...stored.user, dndUntil } };
    const { deliveries, changeDelay, run } = setup({ row, latest: stored.user });
    await run('created');
    expect(deliveries.moveHeld).toHaveBeenCalledExactlyOnceWith(
      USER,
      expect.any(Date),
      expect.any(Date),
    );
    expect(changeDelay).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('a held row of an earlier run is placed again by the settings of now', async () => {
    const dndUntil = new Date(Date.now() + HOUR_MS);
    const row = { ...stored, user: { ...stored.user, dndUntil } };
    const first = setup({ row });
    await first.run('created');
    expect(first.deliveries.moveHeld).not.toHaveBeenCalled();
    const again = setup({ row, created: false });
    await again.run('created');
    expect(again.deliveries.moveHeld).toHaveBeenCalledOnce();
  });

  it('changed settings move the held messages of that person', async () => {
    const { deliveries, run } = setup();
    await run('reschedule');
    expect(deliveries.moveHeld).toHaveBeenCalledExactlyOnceWith(
      USER,
      expect.any(Date),
      expect.any(Date),
    );
  });
});

describe('the second look after a job was put to sleep (UL-358)', () => {
  it.each([
    ['PENDING', 1],
    ['SKIPPED', 0],
  ])('a row that got another time and is %s: its job is moved %i times', async (state, moves) => {
    const until = new Date(Date.now() + 60 * 60_000);
    const settings = { dndUntil: until, tz: 'UTC', workHours: null };
    const changeDelay = vi.fn().mockResolvedValue(undefined);
    const find = () => Promise.resolve({ userId: USER, state, sendAfter: new Date() });
    const schedules = new DeliveryScheduleService(
      {
        find,
        findQuietSettings: () => Promise.resolve(settings),
      } as unknown as NotificationDeliveryRepository,
      { getJob: () => Promise.resolve({ changeDelay }) } as unknown as Queue<TelegramSendJob>,
      {} as Queue,
    );
    await schedules.recheckHeld(ID, until, USER, settings);
    expect(changeDelay).toHaveBeenCalledTimes(moves);
  });
});

describe('a reschedule left to a job of its own (UL-358)', () => {
  it('is the job of the event, with its tries', async () => {
    const add = vi.fn().mockResolvedValue(undefined);
    const schedules = new DeliveryScheduleService(
      {} as NotificationDeliveryRepository,
      {} as Queue<TelegramSendJob>,
      { add } as unknown as Queue,
    );
    await schedules.rescheduleLater(USER);
    expect(add).toHaveBeenCalledExactlyOnceWith(
      'reschedule',
      { userId: USER },
      { attempts: 10, backoff: { type: 'exponential', delay: 5_000 } },
    );
  });
});

describe('the sweep of deliveries (UL-356)', () => {
  it.each(['failed', 'completed', 'unknown'])(
    'queues a row again whose job is %s',
    async (state) => {
      const { calls, run } = setup({ overdue: [lost], jobState: state });
      await run('sweep');
      expect(calls).toEqual([`remove ${telegramJobId(ID)}`, `add ${ID}`]);
    },
  );

  it.each(['waiting', 'delayed', 'active', 'prioritized'])(
    'leaves a row with a %s job alone',
    async (state) => {
      const { calls, run } = setup({ overdue: [lost], jobState: state });
      await run('sweep');
      expect(calls).toEqual([]);
    },
  );

  it.each([
    ['sleeps until an older end of quiet time', LONGEST_BACKOFF_MS + 1, undefined, true],
    ['was put to sleep before the row was due', LONGEST_BACKOFF_MS + 1, -1, true],
    ['waits between two tries', LONGEST_BACKOFF_MS, 1, false],
    ['waits for its place in the chat', LONGEST_BACKOFF_MS + 1, 1, false],
  ])('a due row whose job %s (UL-358, UL-357)', async (_name, jobDelay, ran, woken) => {
    // The same rule for the sweep and for changed settings.
    for (const name of ['sweep', 'reschedule']) {
      const { calls, changeDelay, run } = setup({
        overdue: [lost],
        jobState: 'delayed',
        held: false,
        jobDelay,
        ...(ran !== undefined && { ranAt: lost.sendAfter.getTime() + ran }),
      });
      await run(name);
      expect(changeDelay.mock.calls).toEqual(woken ? [[0]] : []);
      expect(calls).toEqual([]);
    }
  });

  it('ends interrupted and very late rows by their age', async () => {
    const { deliveries, run } = setup();
    await run('sweep');
    expect(deliveries.failInterrupted).toHaveBeenCalledExactlyOnceWith(DELIVERY_SWEEP_GRACE_MS);
    expect(deliveries.giveUpOld).toHaveBeenCalledExactlyOnceWith(DELIVERY_MAX_AGE_MS);
  });

  it('reaches a lost row behind a page of live ones, and stops at its cap', async () => {
    const rows = Array.from({ length: DELIVERY_SWEEP_PAGE + 1 }, (_, n) => ({
      notificationId: `n${String(n)}`,
      sendAfter: new Date(n),
    }));
    const { sends, calls, run } = setup({ overdue: rows, jobState: 'waiting' });
    sends.getJobState.mockImplementation((id: string) =>
      Promise.resolve(id === telegramJobId(rows.at(-1)!.notificationId) ? 'unknown' : 'waiting'),
    );
    await run('sweep');
    expect(calls.at(-1)).toBe(`add ${rows.at(-1)!.notificationId}`);

    const many = setup({ jobState: 'waiting' });
    const page = rows.slice(0, DELIVERY_SWEEP_PAGE);
    many.deliveries.listOverdue.mockImplementation(() => Promise.resolve(page) as never);
    await many.run('sweep');
    expect(many.sends.getJobState).toHaveBeenCalledTimes(DELIVERY_SWEEP_MAX_ROWS);
  });

  it('schedules itself every minute and registers the scheduler again until it stops', () => {
    vi.useFakeTimers();
    const { processor, upsertJobScheduler } = setup();
    processor.onApplicationBootstrap();
    expect(upsertJobScheduler).toHaveBeenCalledExactlyOnceWith(
      'notification-delivery-sweep',
      { every: 60_000 },
      { name: 'sweep' },
    );
    vi.advanceTimersByTime(DELIVERY_SWEEP_RESCHEDULE_MS);
    expect(upsertJobScheduler).toHaveBeenCalledTimes(2);
    processor.onModuleDestroy();
    vi.advanceTimersByTime(DELIVERY_SWEEP_RESCHEDULE_MS);
    expect(upsertJobScheduler).toHaveBeenCalledTimes(2);
  });

  it('refuses a job it does not know', async () => {
    await expect(setup().run('other')).rejects.toThrow('Unknown job other');
  });
});

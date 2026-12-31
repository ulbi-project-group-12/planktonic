// Which notifications get a Telegram delivery, and what the sweep repairs (UL-356), with fakes.
import { Logger } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TelegramSender } from '../../telegram/telegram-sender.js';
import {
  DELIVERY_MAX_AGE_MS,
  type TelegramSendJob,
  telegramJobId,
  telegramJobOptions,
} from './delivery.js';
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
  user: { telegramChatId: 1n as bigint | null, deactivatedAt: null as Date | null },
};

function setup({
  row = stored,
  state = 'PENDING',
  enabled = true,
  overdue = [],
  jobState = 'unknown',
}: {
  row?: typeof stored | null;
  state?: string;
  enabled?: boolean;
  overdue?: OverdueDelivery[];
  jobState?: string;
} = {}) {
  const deliveries = {
    findNotification: vi.fn().mockResolvedValue(row),
    open: vi.fn().mockResolvedValue({ state, sendAfter: new Date() }),
    failInterrupted: vi.fn().mockResolvedValue(0),
    giveUpOld: vi.fn().mockResolvedValue(0),
    listOverdue: vi.fn<NotificationDeliveryRepository['listOverdue']>((_ms, limit, after) => {
      const from = after === undefined ? 0 : overdue.indexOf(after) + 1;
      return Promise.resolve(overdue.slice(from, from + limit)) as never;
    }),
  };
  const calls: string[] = [];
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
  };
  const upsertJobScheduler = vi.fn().mockResolvedValue(undefined);
  const processor = new NotificationDeliveryProcessor(
    deliveries as unknown as NotificationDeliveryRepository,
    { enabled } as TelegramSender,
    { upsertJobScheduler } as unknown as Queue,
    sends as unknown as Queue<TelegramSendJob>,
  );
  const run = (name: string) =>
    processor.process({ name, data: { notificationId: ID } } as unknown as Job);
  return { processor, deliveries, sends, calls, upsertJobScheduler, run };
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
    expect(deliveries.open).toHaveBeenCalledExactlyOnceWith(ID, USER);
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
    ['of a type without a text', { row: { ...stored, type: 'review_requested' } }],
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

describe('the sweep of deliveries (UL-356)', () => {
  const lost: OverdueDelivery = { notificationId: ID, sendAfter: new Date(0) };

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

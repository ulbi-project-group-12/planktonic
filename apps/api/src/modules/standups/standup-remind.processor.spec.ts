import type { Job, Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationService, NotifyInput } from '../notifications/notification.service.js';
import { StandupRemindProcessor } from './standup-remind.processor.js';
import type { OpenRunResult, StandupRunRepository } from './standup-run.repository.js';
import type { StandupRemindJob } from './standup-schedule.js';

const CONFIG = '019a8f00-0000-7000-8000-000000000001';
const thread = {
  messageId: '019a8f00-0000-7000-8000-000000000003',
  channelId: '019a8f00-0000-7000-8000-000000000004',
};
const run = {
  runId: '019a8f00-0000-7000-8000-000000000002',
  localDate: '2026-12-10',
  tz: 'UTC',
  projectId: '019a8f00-0000-7000-8000-000000000005',
  projectKey: 'WEB',
  workspaceId: '019a8f00-0000-7000-8000-000000000006',
  workspaceSlug: 'team',
};

function setup(result: OpenRunResult) {
  const runs = {
    openRun: vi.fn().mockResolvedValue(result),
    listReminderRecipients: vi.fn().mockResolvedValue(['ann', 'bob', 'carl']),
  };
  const notify = vi.fn<(input: NotifyInput) => Promise<string>>().mockResolvedValue('created');
  const events = { publishNew: vi.fn().mockResolvedValue(undefined) };
  const processor = new StandupRemindProcessor(
    runs as unknown as StandupRunRepository,
    { notify } as unknown as NotificationService,
    events as unknown as ConstructorParameters<typeof StandupRemindProcessor>[2],
    { removeJobScheduler: vi.fn() } as unknown as Queue<StandupRemindJob>,
  );
  const process = () =>
    processor.process({ data: { configId: CONFIG }, opts: {} } as Job<StandupRemindJob>);
  return { runs, notify, events, process };
}

describe('StandupRemindProcessor reminders (UL-372)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-10T12:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['created', 'exists'] as const)(
    'reminds every member once, keyed by config, day and user, when the run is %s',
    async (status) => {
      const { runs, notify, events, process } = setup(
        status === 'created' ? { status, ...run, ...thread } : { status, ...run },
      );
      await process();

      expect(runs.listReminderRecipients).toHaveBeenCalledWith(run.projectId, run.workspaceId);
      expect(notify.mock.calls.map(([input]) => input)).toEqual(
        ['ann', 'bob', 'carl'].map((userId) => ({
          userId,
          actorId: null,
          workspaceId: run.workspaceId,
          type: 'standup_reminder',
          entityType: 'STANDUP_RUN',
          entityId: run.runId,
          payload: {
            configId: CONFIG,
            runId: run.runId,
            projectId: run.projectId,
            localDate: '2026-12-10',
            workspaceSlug: 'team',
            projectKey: 'WEB',
          },
          dedupeKey: `remind:${CONFIG}:2026-12-10:${userId}`,
        })),
      );
      expect(events.publishNew).toHaveBeenCalledExactlyOnceWith(
        ['ann', 'bob', 'carl'].map((userId) => ({
          userId,
          dedupeKey: `remind:${CONFIG}:2026-12-10:${userId}`,
        })),
      );
    },
  );

  it.each<OpenRunResult>([
    { status: 'disabled' },
    { status: 'config_missing' },
    { status: 'not_today', localDate: '2026-12-10' },
    { status: 'channel_unavailable' },
    { status: 'no_author' },
  ])('reminds nobody on $status', async (result) => {
    const { notify, process } = setup(result);
    await process();
    expect(notify).not.toHaveBeenCalled();
  });

  // The day is 2026-12-10 in the standup's zone, which starts and ends far from UTC midnight.
  it.each([
    { tz: 'UTC', now: '2026-12-10T23:59:59.999Z', reminded: 3 },
    { tz: 'UTC', now: '2026-12-11T00:00:00.000Z', reminded: 0 },
    { tz: 'Pacific/Kiritimati', now: '2026-12-10T09:59:59.999Z', reminded: 3 },
    { tz: 'Pacific/Kiritimati', now: '2026-12-10T10:00:00.000Z', reminded: 0 },
    { tz: 'Pacific/Pago_Pago', now: '2026-12-11T10:59:59.999Z', reminded: 3 },
    { tz: 'Pacific/Pago_Pago', now: '2026-12-11T11:00:00.000Z', reminded: 0 },
  ])('reminds $reminded at $now for a day in $tz', async ({ tz, now, reminded }) => {
    vi.setSystemTime(new Date(now));
    const { notify, process } = setup({ status: 'exists', ...run, tz });
    await process();
    expect(notify).toHaveBeenCalledTimes(reminded);
  });

  it('reminds the others when one reminder fails, then fails the job for a retry', async () => {
    const { notify, events, process } = setup({ status: 'created', ...run, ...thread });
    notify.mockImplementation(({ userId }) =>
      userId === 'ann'
        ? Promise.reject(new Error('down'))
        : Promise.resolve(userId === 'bob' ? 'created' : 'duplicate'),
    );

    await expect(process()).rejects.toThrow('1 of 3 reminders failed');
    expect(notify).toHaveBeenCalledTimes(3);
    // Only the row this run wrote: the retry sees it as a duplicate and stays silent about it.
    expect(events.publishNew).toHaveBeenCalledExactlyOnceWith([
      { userId: 'bob', dedupeKey: `remind:${CONFIG}:2026-12-10:bob` },
    ]);
  });
});

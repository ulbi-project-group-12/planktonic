import type { Job, Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import type { NotificationService, NotifyInput } from '../notifications/notification.service.js';
import { StandupRemindProcessor } from './standup-remind.processor.js';
import type { OpenRunResult, StandupRunRepository } from './standup-run.repository.js';
import type { StandupRemindJob } from './standup-schedule.js';

const CONFIG = '019a8f00-0000-7000-8000-000000000001';
const run = {
  runId: '019a8f00-0000-7000-8000-000000000002',
  messageId: '019a8f00-0000-7000-8000-000000000003',
  channelId: '019a8f00-0000-7000-8000-000000000004',
  localDate: '2026-12-10',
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
  const processor = new StandupRemindProcessor(
    runs as unknown as StandupRunRepository,
    { notify } as unknown as NotificationService,
    { removeJobScheduler: vi.fn() } as unknown as Queue<StandupRemindJob>,
  );
  const process = () =>
    processor.process({ data: { configId: CONFIG }, opts: {} } as Job<StandupRemindJob>);
  return { runs, notify, process };
}

describe('StandupRemindProcessor reminders (UL-372)', () => {
  it.each(['created', 'exists'] as const)(
    'reminds every member once, keyed by config, day and user, when the run is %s',
    async (status) => {
      const { runs, notify, process } = setup({ status, ...run });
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
            channelId: run.channelId,
            threadRootId: run.messageId,
            workspaceSlug: 'team',
            projectKey: 'WEB',
          },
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

  it('reminds the others when one reminder fails, then fails the job for a retry', async () => {
    const { notify, process } = setup({ status: 'created', ...run });
    notify.mockImplementation(({ userId }) =>
      userId === 'ann' ? Promise.reject(new Error('down')) : Promise.resolve('duplicate'),
    );

    await expect(process()).rejects.toThrow('1 of 3 reminders failed');
    expect(notify).toHaveBeenCalledTimes(3);
  });
});

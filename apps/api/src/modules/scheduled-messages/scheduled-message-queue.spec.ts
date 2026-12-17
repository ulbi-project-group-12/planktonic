import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  type ScheduledJobResult,
  ScheduledMessageQueue,
  type SendScheduledJob,
  sendJobId,
} from './scheduled-message-queue.js';

const row = {
  id: '019a8f00-0000-7000-8000-0000000000aa',
  version: 3,
  sendAt: new Date('2026-12-10T09:00:00.000Z'),
};
const NOW = new Date('2026-12-10T09:05:00.000Z').getTime();

function setup(existing: { state: string } | undefined) {
  const remove = vi.fn();
  const job =
    existing === undefined
      ? undefined
      : { getState: vi.fn().mockResolvedValue(existing.state), remove };
  const getJob = vi.fn().mockResolvedValue(job);
  const add = vi.fn();
  const queue = new ScheduledMessageQueue({ getJob, add } as unknown as Queue<
    SendScheduledJob,
    ScheduledJobResult
  >);
  return { queue, getJob, add, remove };
}

describe('ScheduledMessageQueue.requeue', () => {
  it('queues a due message whose job is gone', async () => {
    const { queue, getJob, add } = setup(undefined);

    await expect(queue.requeue(row, NOW)).resolves.toBe(true);
    expect(getJob).toHaveBeenCalledWith(sendJobId(row.id, row.version));
    expect(add).toHaveBeenCalledWith(
      'send',
      { scheduledMessageId: row.id, version: 3 },
      expect.objectContaining({ jobId: sendJobId(row.id, row.version), delay: 0, attempts: 5 }),
    );
  });

  it.each(['failed', 'completed'])(
    'replaces a %s job of the same id, which BullMQ would otherwise keep in place of the add',
    async (state) => {
      // A database outage failed every attempt at the claim: the row is still PENDING, the job is
      // in the failed set for the retention, and a plain add of its id would be a no-op.
      const { queue, add, remove } = setup({ state });

      await expect(queue.requeue(row, NOW)).resolves.toBe(true);
      expect(remove).toHaveBeenCalledOnce();
      expect(remove.mock.invocationCallOrder[0]).toBeLessThan(add.mock.invocationCallOrder[0]!);
      expect(add).toHaveBeenCalledOnce();
    },
  );

  it.each(['waiting', 'delayed', 'active', 'prioritized'])(
    'leaves a %s job alone',
    async (state) => {
      const { queue, add, remove } = setup({ state });

      await expect(queue.requeue(row, NOW)).resolves.toBe(false);
      expect(remove).not.toHaveBeenCalled();
      expect(add).not.toHaveBeenCalled();
    },
  );
});

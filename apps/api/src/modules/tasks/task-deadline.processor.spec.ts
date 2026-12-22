import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  KEEP_DUE_REMINDER_DAYS,
  TASK_DEADLINE_BATCH,
  TaskDeadlineProcessor,
} from './task-deadline.processor.js';
import type { TaskDeadlineRepository } from './task-deadline.repository.js';

function setup() {
  const deadlines = {
    announceDueSoon: vi
      .fn<TaskDeadlineRepository['announceDueSoon']>()
      .mockResolvedValue({ found: 0, announced: 0 }),
    deleteOldReminders: vi.fn<TaskDeadlineRepository['deleteOldReminders']>().mockResolvedValue(0),
  };
  const queue = { upsertJobScheduler: vi.fn().mockResolvedValue(undefined) };
  const processor = new TaskDeadlineProcessor(
    deadlines as unknown as TaskDeadlineRepository,
    queue as unknown as Queue,
  );
  return { processor, deadlines, queue };
}

describe('TaskDeadlineProcessor', () => {
  it('scans batch after batch until one comes back short, even one another worker took', async () => {
    const { processor, deadlines } = setup();
    deadlines.announceDueSoon
      .mockResolvedValueOnce({ found: TASK_DEADLINE_BATCH, announced: TASK_DEADLINE_BATCH })
      .mockResolvedValueOnce({ found: TASK_DEADLINE_BATCH, announced: 0 })
      .mockResolvedValueOnce({ found: 3, announced: 2 });

    await expect(processor.process()).resolves.toEqual({
      outcome: 'scanned',
      announced: TASK_DEADLINE_BATCH + 2,
      deleted: 0,
    });
    expect(deadlines.announceDueSoon).toHaveBeenCalledTimes(3);
    expect(deadlines.announceDueSoon).toHaveBeenCalledWith(TASK_DEADLINE_BATCH);
  });

  it('deletes old reminder rows batch after batch', async () => {
    const { processor, deadlines } = setup();
    deadlines.deleteOldReminders
      .mockResolvedValueOnce(TASK_DEADLINE_BATCH)
      .mockResolvedValueOnce(4);

    await expect(processor.process()).resolves.toMatchObject({ deleted: TASK_DEADLINE_BATCH + 4 });
    expect(deadlines.deleteOldReminders).toHaveBeenCalledTimes(2);
    expect(deadlines.deleteOldReminders).toHaveBeenCalledWith(
      KEEP_DUE_REMINDER_DAYS,
      TASK_DEADLINE_BATCH,
    );
  });

  it('schedules itself every hour under one fixed id', () => {
    const { processor, queue } = setup();
    processor.onApplicationBootstrap();
    expect(queue.upsertJobScheduler).toHaveBeenCalledExactlyOnceWith(
      'tasks-deadline',
      { every: 3_600_000 },
      { name: 'scan' },
    );
  });

  it('logs a scheduler that could not be registered instead of failing the startup', async () => {
    const { processor, queue } = setup();
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    queue.upsertJobScheduler.mockRejectedValueOnce(new Error('Redis is down'));

    processor.onApplicationBootstrap();
    await vi.waitFor(() => {
      expect(error).toHaveBeenCalledWith(expect.stringContaining('Redis is down'));
    });
  });
});

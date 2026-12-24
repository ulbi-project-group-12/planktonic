import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  type TaskBlockedPayload,
  TaskBlockedPayloadSchema,
} from '../../core/outbox/outbox-events.js';
import { TaskBlockedProcessor, type TaskBlockedResult } from './task-blocked.processor.js';

const payload: TaskBlockedPayload = TaskBlockedPayloadSchema.parse({
  dedupeKey: 'task.blocked:0198e99f-5b4d-7b3f-b58f-0e675c876ec1:3',
  task: {
    id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
    key: 'WEB-1',
    title: 'Secret plan',
    version: 3,
  },
  project: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec4', key: 'WEB' },
  workspaceId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec5',
  assignee: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Bob' },
  blockedBy: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'Ann' },
  blockedAt: '2026-12-24T12:00:00.000Z',
});

describe('TaskBlockedProcessor', () => {
  it('logs the block without the title and answers its dedupe key', async () => {
    const processor = new TaskBlockedProcessor();
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const job = { id: 'outbox-id', data: payload } as unknown as Job<
      TaskBlockedPayload,
      TaskBlockedResult
    >;

    await expect(processor.process(job)).resolves.toEqual({ dedupeKey: payload.dedupeKey });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('WEB-1'));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Secret plan'));
    log.mockRestore();
  });
});

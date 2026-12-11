import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  type TaskAssignedPayload,
  TaskAssignedPayloadSchema,
} from '../../core/outbox/outbox-events.js';
import { TaskAssignedProcessor, type TaskAssignedResult } from './task-assigned.processor.js';

const payload: TaskAssignedPayload = TaskAssignedPayloadSchema.parse({
  dedupeKey: 'task.assigned:0198e99f-5b4d-7b3f-b58f-0e675c876ec1:2',
  task: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1', key: 'WEB-1', title: 'Task', version: 2 },
  project: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec4', key: 'WEB' },
  workspaceId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec5',
  assignee: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Bob' },
  previousAssignee: null,
  assignedBy: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'Ann' },
  assignedAt: '2026-12-10T12:00:00.000Z',
});

describe('TaskAssignedProcessor', () => {
  it('logs the assignment and answers its dedupe key, the same on a repeated run', async () => {
    const processor = new TaskAssignedProcessor();
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const job = { id: 'outbox-id', data: payload } as unknown as Job<
      TaskAssignedPayload,
      TaskAssignedResult
    >;

    await expect(processor.process(job)).resolves.toEqual({ dedupeKey: payload.dedupeKey });
    await expect(processor.process(job)).resolves.toEqual({ dedupeKey: payload.dedupeKey });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('WEB-1'));
  });

  it('rejects a payload without the people the notification needs', () => {
    expect(TaskAssignedPayloadSchema.safeParse({ ...payload, assignedBy: undefined }).success).toBe(
      false,
    );
    expect(TaskAssignedPayloadSchema.safeParse({ ...payload, assignee: null }).success).toBe(false);
  });
});

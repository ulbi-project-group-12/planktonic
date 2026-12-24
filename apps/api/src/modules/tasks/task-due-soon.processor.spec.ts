import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { expect, it, vi } from 'vitest';
import {
  type TaskDueSoonPayload,
  TaskDueSoonPayloadSchema,
} from '../../core/outbox/outbox-events.js';
import { TaskDueSoonProcessor, type TaskDueSoonResult } from './task-due-soon.processor.js';

const payload: TaskDueSoonPayload = TaskDueSoonPayloadSchema.parse({
  dedupeKey: 'due:0198e99f-5b4d-7b3f-b58f-0e675c876ec1:2026-12-23',
  task: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1', key: 'WEB-1', title: 'Secret plan' },
  project: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec4', key: 'WEB' },
  workspaceId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec5',
  assignee: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Bob' },
  dueAt: '2026-12-23T12:00:00.000Z',
});

it('logs the event without the title and answers its dedupe key', async () => {
  const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  const job = { id: 'outbox-id', data: payload } as unknown as Job<
    TaskDueSoonPayload,
    TaskDueSoonResult
  >;

  await expect(new TaskDueSoonProcessor().process(job)).resolves.toEqual({
    dedupeKey: payload.dedupeKey,
  });
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('WEB-1'));
  expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Secret plan'));
});

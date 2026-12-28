import { describe, expect, it } from 'vitest';
import { QUEUES } from '../queue/queue-names.js';
import {
  isOutboxEventType,
  OUTBOX_EVENTS,
  outboxQueues,
  TaskBlockedPayloadSchema,
} from './outbox-events.js';

describe('OUTBOX_EVENTS', () => {
  it('routes every event to a known queue', () => {
    const queues: string[] = Object.values(QUEUES);
    for (const route of Object.values(OUTBOX_EVENTS)) expect(queues).toContain(route.queue);
  });

  it('never routes to the relay queue itself', () => {
    expect(outboxQueues()).not.toContain(QUEUES.outboxRelay);
  });

  it('lists each target queue once', () => {
    expect(new Set(outboxQueues()).size).toBe(outboxQueues().length);
  });

  it('never lets a route set its own jobId (the relay uses the outbox id)', () => {
    for (const route of Object.values(OUTBOX_EVENTS) as { options?: object }[]) {
      expect(route.options ?? {}).not.toHaveProperty('jobId');
    }
  });

  it('retries every task notification with a pause (UL-345)', () => {
    for (const type of ['task.assigned', 'task.blocked', 'task.due_soon'] as const) {
      expect(OUTBOX_EVENTS[type].options).toEqual({
        attempts: 3,
        backoff: { type: 'exponential', delay: 5_000 },
      });
    }
  });

  it('knows its own types and nothing else', () => {
    expect(isOutboxEventType('debug.ping')).toBe(true);
    expect(isOutboxEventType('task.assigned')).toBe(true);
    expect(isOutboxEventType('toString')).toBe(false);
    expect(isOutboxEventType('file.unknown')).toBe(false);
  });

  it('routes voice.access_revoke_requested with bounded attempts, backoff and uuid payload (UL-767)', () => {
    const route = OUTBOX_EVENTS['voice.access_revoke_requested'];
    expect(route.queue).toBe(QUEUES.voiceAccess);
    expect(route.job).toBe('revoke');
    expect(route.options).toEqual({
      attempts: 5,
      backoff: { type: 'exponential', delay: 2_000 },
    });
    const id = '0193a4f2-7c1d-7b3e-8f00-123456789abc';
    expect(route.payload.safeParse({ revocationId: id }).success).toBe(true);
    for (const bad of [{}, { revocationId: 'not-a-uuid' }, { revocationId: 42 }]) {
      expect(route.payload.safeParse(bad).success).toBe(false);
    }
    expect(isOutboxEventType('voice.access_revoke_requested')).toBe(true);
    expect(outboxQueues()).toContain(QUEUES.voiceAccess);
  });

  it('refuses a `task.blocked` payload without an assignee (UL-305)', () => {
    const id = '0198e99f-5b4d-7b3f-b58f-0e675c876ec1';
    const payload = {
      dedupeKey: `task.blocked:${id}:2`,
      task: { id, key: 'WEB-1', title: 'Task', version: 2 },
      project: { id, key: 'WEB' },
      workspaceId: id,
      assignee: { id, name: 'Bob' },
      blockedBy: { id, name: 'Ann' },
      blockedAt: '2026-12-24T12:00:00.000Z',
    };

    expect(TaskBlockedPayloadSchema.safeParse(payload).success).toBe(true);
    for (const assignee of [undefined, null]) {
      expect(TaskBlockedPayloadSchema.safeParse({ ...payload, assignee }).success).toBe(false);
    }
  });
});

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
      // It depends on the payload, so it has a field of its own.
      expect(route.options ?? {}).not.toHaveProperty('deduplication');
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

  it('retries an account letter for hours, in a queue of its own, with ids only (UL-565)', () => {
    const route = OUTBOX_EVENTS['user.account_letter'];
    const queues = Object.values(OUTBOX_EVENTS).map(({ queue }) => queue);
    expect(queues.filter((queue) => queue === route.queue)).toHaveLength(1);
    expect(route.options).toEqual({
      attempts: 10,
      backoff: { type: 'exponential', delay: 30_000 },
    });
    const id = '0193a4f2-7c1d-7b3e-8f00-123456789abc';
    expect(route.payload.parse({ userId: id, auditId: id, reason: 'x', email: 'y' })).toEqual({
      userId: id,
      auditId: id,
    });
  });

  it('gives the command of a project the priority of the channel one, and more attempts (UL-1093)', () => {
    const channel = OUTBOX_EVENTS['ai.index.channel'].options;
    const project = OUTBOX_EVENTS['ai.index.project'].options;
    expect(project).toEqual({ ...channel, attempts: 10 });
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
    expect(route.payload.parse({ revocationId: id, once: true })).toEqual({
      revocationId: id,
      once: true,
    });
    for (const bad of [{}, { revocationId: 'not-a-uuid' }, { revocationId: 42 }]) {
      expect(route.payload.safeParse(bad).success).toBe(false);
    }
    expect(isOutboxEventType('voice.access_revoke_requested')).toBe(true);
    expect(outboxQueues()).toContain(QUEUES.voiceAccess);
  });

  describe('ai.index.windows (UL-388)', () => {
    const { deduplication, options } = OUTBOX_EVENTS['ai.index.windows'];
    const CHANNEL = '0193a4f2-7c1d-7b3e-8f00-123456789abc';
    const idOf = (seq: string, channelId = CHANNEL) => deduplication!({ channelId, seq }).id;

    it('gives the messages of a block of ten one id, and the next block another', () => {
      expect(idOf('1')).toBe(`ai-windows:${CHANNEL}:1`);
      expect(idOf('10')).toBe(idOf('1'));
      expect(idOf('11')).toBe(`ai-windows:${CHANNEL}:11`);
      // Past what a double holds.
      expect(idOf('9007199254740993')).toBe(`ai-windows:${CHANNEL}:9007199254740991`);
      expect(idOf('9007199254741001')).toBe(`ai-windows:${CHANNEL}:9007199254741001`);
    });

    it('names the channel in the id', () => {
      expect(idOf('1', '0193a4f2-7c1d-7b3e-8f00-123456789abd')).not.toBe(idOf('1'));
    });

    it('waits, keeps a change made during a run, and never drops one after it', () => {
      expect(deduplication!({ channelId: CHANNEL, seq: '1' })).toEqual({
        id: idOf('1'),
        keepLastIfActive: true,
      });
      expect(options).toEqual({
        priority: 10,
        delay: 30_000,
        attempts: 8,
        backoff: { type: 'exponential', delay: 30_000 },
      });
    });
  });

  describe('ai.index.task (UL-391)', () => {
    const { deduplication, options, payload } = OUTBOX_EVENTS['ai.index.task'];

    it('keeps one job per task, with the rules of a changed message', () => {
      const taskId = '0198c1a2-0000-7000-8000-000000000001';
      expect(payload.parse({ taskId })).toEqual({ taskId });
      expect(deduplication!({ taskId })).toEqual({
        id: `ai-task:${taskId}`,
        keepLastIfActive: true,
      });
      expect(options).toEqual(OUTBOX_EVENTS['ai.index.windows'].options);
    });
  });

  describe.each([
    ['ai.index.decision', 'decisionId', 'ai-decision', 'reindex-decision'],
    ['ai.index.standup_answer', 'messageId', 'ai-standup', 'reindex-standup-answer'],
  ] as const)('%s (UL-392)', (type, key, prefix, job) => {
    it('keeps one job per row, with the rules of a changed message', () => {
      const route = OUTBOX_EVENTS[type];
      const id = '0198c1a2-0000-7000-8000-000000000001';
      const payload = route.payload.parse({ [key]: id }) as never;
      expect(payload).toEqual({ [key]: id });
      expect(route.deduplication!(payload)).toEqual({
        id: `${prefix}:${id}`,
        keepLastIfActive: true,
      });
      expect(route.job).toBe(job);
      expect(route.options).toEqual(OUTBOX_EVENTS['ai.index.windows'].options);
    });
  });

  describe('ai.index.thread (UL-390)', () => {
    const { deduplication, options, payload } = OUTBOX_EVENTS['ai.index.thread'];
    const channelId = '0193a4f2-7c1d-7b3e-8f00-123456789abc';
    const rootId = '0193a4f2-7c1d-7b3e-8f00-123456789abd';
    const idOf = (threadSeq: string) => deduplication!({ channelId, rootId, threadSeq }).id;

    it('gives the first 200 replies one id, and every 20 later ones another', () => {
      expect(idOf('1')).toBe(`ai-thread:${rootId}:1`);
      expect(idOf('200')).toBe(idOf('1'));
      expect(idOf('201')).toBe(`ai-thread:${rootId}:201`);
      expect(idOf('220')).toBe(idOf('201'));
      expect(idOf('221')).toBe(`ai-thread:${rootId}:221`);
    });

    it('waits, retries and keeps a change made during a run, as the windows do', () => {
      expect(deduplication!({ channelId, rootId, threadSeq: '1' })).toEqual({
        id: idOf('1'),
        keepLastIfActive: true,
      });
      expect(options).toEqual(OUTBOX_EVENTS['ai.index.windows'].options);
    });

    it('refuses a reply without a place', () => {
      expect(payload.safeParse({ channelId, rootId, threadSeq: '0' }).success).toBe(false);
    });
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

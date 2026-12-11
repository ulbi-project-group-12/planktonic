import { describe, expect, it } from 'vitest';
import { QUEUES } from '../queue/queue-names.js';
import { isOutboxEventType, OUTBOX_EVENTS, outboxQueues } from './outbox-events.js';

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

  it('knows its own types and nothing else', () => {
    expect(isOutboxEventType('debug.ping')).toBe(true);
    expect(isOutboxEventType('task.assigned')).toBe(true);
    expect(isOutboxEventType('toString')).toBe(false);
    expect(isOutboxEventType('file.unknown')).toBe(false);
  });
});

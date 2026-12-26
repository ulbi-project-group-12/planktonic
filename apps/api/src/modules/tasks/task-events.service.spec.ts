import { describe, expect, it } from 'vitest';
import type { TaskEventsRepository } from './task-events.repository.js';
import { TaskEventsService } from './task-events.service.js';
import type { TasksService } from './tasks.service.js';

describe('TaskEventsService', () => {
  it('shows that GitHub moved the task, and not by which delivery (UL-326)', async () => {
    const row = {
      id: 1n,
      kind: 'STATUS',
      actorType: 'GITHUB',
      actor: null,
      deliveryId: 'delivery-1',
      before: { name: 'To do' },
      after: { name: 'Review' },
      createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    const tasks = { requireReadableTask: () => Promise.resolve({ task: { id: 'task' } }) };
    const repository = { listByTask: () => Promise.resolve([row]) };
    const service = new TaskEventsService(
      tasks as unknown as TasksService,
      repository as unknown as TaskEventsRepository,
    );
    const { events } = await service.listEvents('acme', 'WEB', 'WEB-1', { limit: 10 }, 'user');
    expect(events).toMatchObject([{ actorType: 'GITHUB', deliveryId: null, after: 'Review' }]);
    expect(JSON.stringify(events)).not.toContain('delivery-1');
  });
});

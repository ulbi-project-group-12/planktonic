import { describe, expect, it } from 'vitest';
import { isTaskOverdue } from './due';

const now = new Date('2026-12-10T12:00:00.000Z');

describe('isTaskOverdue', () => {
  it('is overdue once the deadline instant is in the past', () => {
    expect(isTaskOverdue({ dueAt: '2026-12-10T11:59:00.000Z', status: 'TODO' }, now)).toBe(true);
    expect(isTaskOverdue({ dueAt: '2026-12-10T12:01:00.000Z', status: 'TODO' }, now)).toBe(false);
  });

  it('is never overdue without a deadline or once the task is done', () => {
    expect(isTaskOverdue({ dueAt: null, status: 'IN_PROGRESS' }, now)).toBe(false);
    expect(isTaskOverdue({ dueAt: '2026-12-01T00:00:00.000Z', status: 'DONE' }, now)).toBe(false);
  });
});

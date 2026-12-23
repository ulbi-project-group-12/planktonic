import type { TaskResponse } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { MAX_TASK_MATCHES, matchTasks } from './match-tasks';

function task(number: number, title: string): TaskResponse {
  return {
    id: `0198e99f-5b4d-7b3f-b58f-${String(number).padStart(12, '0')}`,
    key: `WEB-${String(number)}`,
    number,
    title,
    description: '',
    status: 'TODO',
    column: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'To do', category: 'TODO' },
    assignee: null,
    priority: 'MEDIUM',
    dueAt: null,
    blockedReason: null,
    author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
    version: 1,
    createdAt: '2026-12-07T09:00:00.000Z',
  };
}

describe('matchTasks', () => {
  const tasks = [task(1, 'Login page'), task(2, 'Signup form'), task(10, 'Login rate limit')];

  it('matches the title case-insensitively, newest first', () => {
    expect(matchTasks(tasks, 'LOGIN').map((t) => t.key)).toEqual(['WEB-10', 'WEB-1']);
  });

  it('puts the exact key before keys that only contain it', () => {
    expect(matchTasks(tasks, 'web-1').map((t) => t.key)).toEqual(['WEB-1', 'WEB-10']);
  });

  it('offers the newest tasks for an empty query, capped', () => {
    const many = Array.from({ length: 30 }, (_, index) => task(index + 1, `Task ${String(index)}`));
    const result = matchTasks(many, '  ');
    expect(result).toHaveLength(MAX_TASK_MATCHES);
    expect(result[0]?.key).toBe('WEB-30');
  });
});

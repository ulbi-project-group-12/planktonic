import { describe, expect, it } from 'vitest';
import {
  CreateTaskRequestSchema,
  ListTasksResponseSchema,
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_KEY_PATTERN,
  TASK_TITLE_MAX_LENGTH,
  TaskKeyParamsSchema,
  TaskResponseSchema,
} from './task.js';

const task = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  key: 'WEB-12',
  number: 12,
  title: 'Implement tasks',
  description: '',
  status: 'TODO',
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
  version: 1,
  createdAt: '2026-12-03T09:00:00.000Z',
} as const;

describe('task contracts', () => {
  it('accepts a create request and defaults the description', () => {
    expect(CreateTaskRequestSchema.parse({ title: ' Implement tasks ' })).toEqual({
      title: 'Implement tasks',
      description: '',
    });
  });

  it('rejects an empty or overlong title', () => {
    expect(CreateTaskRequestSchema.safeParse({ title: ' ' }).success).toBe(false);
    expect(
      CreateTaskRequestSchema.safeParse({ title: 'x'.repeat(TASK_TITLE_MAX_LENGTH + 1) }).success,
    ).toBe(false);
  });

  it('rejects an overlong description or one with a null character', () => {
    expect(
      CreateTaskRequestSchema.safeParse({
        title: 'Task',
        description: 'x'.repeat(TASK_DESCRIPTION_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      CreateTaskRequestSchema.safeParse({ title: 'Task', description: 'a\u0000b' }).success,
    ).toBe(false);
  });

  it('accepts a task response with a project-local key', () => {
    expect(TaskResponseSchema.parse(task)).toEqual(task);
    expect(ListTasksResponseSchema.parse([task])).toEqual([task]);
  });

  it('rejects a malformed key or a non-positive number', () => {
    expect(TASK_KEY_PATTERN.test('WEB-12')).toBe(true);
    expect(TASK_KEY_PATTERN.test('WEB-0')).toBe(false);
    expect(TASK_KEY_PATTERN.test('1WEB-12')).toBe(false);
    expect(TaskResponseSchema.safeParse({ ...task, key: 'web-12' }).success).toBe(false);
    expect(TaskResponseSchema.safeParse({ ...task, number: 0 }).success).toBe(false);
  });

  it('parses the task key path params and rejects malformed keys', () => {
    expect(TaskKeyParamsSchema.parse({ slug: 'team', key: 'WEB', taskKey: 'WEB-12' })).toEqual({
      slug: 'team',
      key: 'WEB',
      taskKey: 'WEB-12',
    });
    for (const taskKey of ['web-12', 'WEB-0', 'WEB', 'WEB-12x']) {
      expect(TaskKeyParamsSchema.safeParse({ slug: 'team', key: 'WEB', taskKey }).success).toBe(
        false,
      );
    }
  });
});

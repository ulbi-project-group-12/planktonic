import { describe, expect, it } from 'vitest';
import {
  CHECKLIST_ITEM_TEXT_MAX_LENGTH,
  ChecklistItemSchema,
  CreateChecklistItemRequestSchema,
  UpdateChecklistItemRequestSchema,
} from './task-checklist.js';
import { ChecklistItemParamsSchema, TaskResponseSchema } from './task.js';

const ITEM_ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ea1';

describe('CreateChecklistItemRequestSchema', () => {
  it('trims the text', () => {
    expect(CreateChecklistItemRequestSchema.parse({ text: '  Write tests  ' })).toEqual({
      text: 'Write tests',
    });
  });

  it.each([
    ['blank', { text: '   ' }],
    ['too long', { text: 'x'.repeat(CHECKLIST_ITEM_TEXT_MAX_LENGTH + 1) }],
    ['NUL', { text: 'a\u0000b' }],
    ['unknown key', { text: 'a', done: true }],
    ['missing', {}],
  ])('rejects %s text', (_name, body) => {
    expect(CreateChecklistItemRequestSchema.safeParse(body).success).toBe(false);
  });

  it('takes a request key, or none from older clients (UL-592)', () => {
    const body = { text: 'a', clientRequestId: '7c9e6679-7425-40de-944b-e07fc1f90ae7' };
    expect(CreateChecklistItemRequestSchema.parse(body)).toEqual(body);
    expect(
      CreateChecklistItemRequestSchema.safeParse({ ...body, clientRequestId: null }).success,
    ).toBe(true);
    expect(
      CreateChecklistItemRequestSchema.safeParse({ ...body, clientRequestId: 'me' }).success,
    ).toBe(false);
  });

  it('accepts text at the limit', () => {
    const text = 'x'.repeat(CHECKLIST_ITEM_TEXT_MAX_LENGTH);
    expect(CreateChecklistItemRequestSchema.parse({ text })).toEqual({ text });
  });
});

describe('UpdateChecklistItemRequestSchema', () => {
  it('takes only a boolean mark', () => {
    expect(UpdateChecklistItemRequestSchema.parse({ done: true })).toEqual({ done: true });
    expect(UpdateChecklistItemRequestSchema.safeParse({ done: 'yes' }).success).toBe(false);
    expect(UpdateChecklistItemRequestSchema.safeParse({ done: true, text: 'x' }).success).toBe(
      false,
    );
  });
});

describe('ChecklistItemParamsSchema', () => {
  it('requires a uuidv7 item id next to the task key', () => {
    const params = { slug: 'team', key: 'WEB', taskKey: 'WEB-1' };
    expect(ChecklistItemParamsSchema.parse({ ...params, itemId: ITEM_ID }).itemId).toBe(ITEM_ID);
    expect(ChecklistItemParamsSchema.safeParse({ ...params, itemId: 'nope' }).success).toBe(false);
  });
});

describe('TaskResponseSchema checklist', () => {
  const task = {
    id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
    key: 'WEB-1',
    number: 1,
    title: 'Task',
    description: '',
    status: 'TODO',
    column: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'To do', category: 'TODO' },
    author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Anna' },
    assignee: null,
    version: 1,
    createdAt: '2026-12-10T10:00:00.000Z',
    priority: 'MEDIUM',
    dueAt: null,
    blockedReason: null,
  };

  it('is optional and carries items when present', () => {
    expect(TaskResponseSchema.parse(task).checklist).toBeUndefined();
    const item = { id: ITEM_ID, text: 'Item', done: false, position: 'a0' };
    expect(TaskResponseSchema.parse({ ...task, checklist: [item] }).checklist).toEqual([item]);
    expect(ChecklistItemSchema.safeParse({ ...item, position: '' }).success).toBe(false);
  });
});

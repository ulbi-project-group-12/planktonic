import { describe, expect, it } from 'vitest';
import {
  BoardResponseSchema,
  ListMyTasksResponseSchema,
  TASK_BLOCKED_REASON_MAX_LENGTH,
  CreateTaskRequestSchema,
  ListBoardColumnsResponseSchema,
  ListTasksResponseSchema,
  MoveTaskRequestSchema,
  MoveTaskResponseSchema,
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_KEY_PATTERN,
  TASK_TITLE_MAX_LENGTH,
  TASK_MENTIONS_MAX_KEYS,
  TaskKeyParamsSchema,
  TaskKeyUsedResponseSchema,
  TaskMentionsQuerySchema,
  TaskResponseSchema,
  TaskSourceMessageSchema,
  TaskVersionConflictResponseSchema,
  UpdateTaskRequestSchema,
} from './task.js';
import { toValidationIssue } from './validation-issue.js';

const task = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  key: 'WEB-12',
  number: 12,
  title: 'Implement tasks',
  description: '',
  status: 'TODO',
  column: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'To do', category: 'TODO' },
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
  assignee: null,
  version: 1,
  createdAt: '2026-12-03T09:00:00.000Z',
  priority: 'MEDIUM',
  dueAt: null,
  blockedReason: null,
} as const;

describe('task contracts', () => {
  it('takes a trimmed blocked reason of 1 to 500 characters, or null to unblock (UL-304)', () => {
    const parse = (blockedReason: unknown) =>
      UpdateTaskRequestSchema.safeParse({ version: 3, blockedReason });

    expect(parse('  waiting for the API  ').data).toEqual({
      version: 3,
      blockedReason: 'waiting for the API',
    });
    expect(parse('a'.repeat(TASK_BLOCKED_REASON_MAX_LENGTH)).success).toBe(true);
    expect(parse(null).data).toEqual({ version: 3, blockedReason: null });
    for (const reason of ['', '   ', 'a'.repeat(501), 'a\u0000b', 5]) {
      expect(parse(reason).success).toBe(false);
    }
  });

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

  it('takes an assignee and a request key, or neither from older clients (UL-1022)', () => {
    const id = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
    const sent = { title: 'Task', description: '', assigneeId: id, clientRequestId: id };
    expect(CreateTaskRequestSchema.parse(sent)).toEqual(sent);
    for (const field of ['assigneeId', 'clientRequestId']) {
      expect(CreateTaskRequestSchema.safeParse({ title: 'Task', [field]: null }).success).toBe(
        true,
      );
      expect(CreateTaskRequestSchema.safeParse({ title: 'Task', [field]: 'me' }).success).toBe(
        false,
      );
    }
  });

  it('names the earlier task in the refusal of a used key, or none (UL-1022)', () => {
    const refusal = {
      statusCode: 409,
      code: 'task.client_request_id_reused',
      message: 'Used',
      error: 'Conflict',
    };
    for (const taskKey of ['WEB-12', null]) {
      expect(TaskKeyUsedResponseSchema.safeParse({ ...refusal, taskKey }).success).toBe(true);
    }
    expect(TaskKeyUsedResponseSchema.safeParse(refusal).success).toBe(false);
  });

  it('accepts a create request with a source message id (UL-283)', () => {
    expect(
      CreateTaskRequestSchema.parse({
        title: 'From a message',
        sourceMessageId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
      }),
    ).toEqual({
      title: 'From a message',
      description: '',
      sourceMessageId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
    });
    // Only uuidv7 passes: a v4-shaped id is a client bug, not a message reference.
    expect(
      CreateTaskRequestSchema.safeParse({
        title: 'Task',
        sourceMessageId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
      }).success,
    ).toBe(false);
  });

  it('accepts the source message block in the task response', () => {
    const sourceMessage = {
      messageId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
      channelId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2',
      authorName: 'Ann',
      preview: 'the report text',
      deleted: false,
      channelReadable: true,
    };
    expect(TaskResponseSchema.parse({ ...task, sourceMessage }).sourceMessage).toEqual(
      sourceMessage,
    );
    // The tombstone of a deleted message the reader could see.
    const deleted = { ...sourceMessage, authorName: null, preview: null, deleted: true };
    expect(TaskResponseSchema.safeParse({ ...task, sourceMessage: deleted }).success).toBe(true);
    expect(TaskResponseSchema.parse({ ...task, sourceMessage: null }).sourceMessage).toBeNull();
  });

  it('takes nothing but an empty block for a source the reader may not read (UL-884)', () => {
    const hidden = {
      messageId: null,
      channelId: null,
      authorName: null,
      preview: null,
      deleted: false,
      channelReadable: false,
    };
    const accepts = (change: object) =>
      TaskSourceMessageSchema.safeParse({ ...hidden, ...change }).success;
    expect(accepts({})).toBe(true);
    for (const leak of [
      { messageId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1' },
      { channelId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2' },
      { authorName: 'Ann' },
      { preview: 'the report text' },
      { deleted: true },
    ]) {
      expect(accepts(leak)).toBe(false);
    }
    // A readable source is always named: the card links to it.
    expect(accepts({ channelReadable: true })).toBe(false);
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

  it('accepts a patch with version and normalizes editable fields', () => {
    expect(
      UpdateTaskRequestSchema.parse({
        version: 2,
        title: '  Rename task  ',
        description: '  New details  ',
      }),
    ).toEqual({ version: 2, title: 'Rename task', description: 'New details' });
    expect(UpdateTaskRequestSchema.parse({ version: 2, description: '' })).toEqual({
      version: 2,
      description: '',
    });
  });

  it('requires at least one editable field besides version', () => {
    const result = UpdateTaskRequestSchema.safeParse({ version: 2 }, { reportInput: true });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => toValidationIssue(issue))).toEqual([
        expect.objectContaining({ code: 'validation.empty_update' }),
      ]);
    }
  });

  it('rejects an unknown field or an out-of-range version', () => {
    expect(
      UpdateTaskRequestSchema.safeParse({ version: 1, title: 'x', assignee: 'u' }).success,
    ).toBe(false);
    for (const version of [undefined, 0, 1.5, 2_147_483_648]) {
      expect(UpdateTaskRequestSchema.safeParse({ version, title: 'x' }).success).toBe(false);
    }
  });

  it('accepts a status change by column id and rejects a malformed one (UL-280)', () => {
    const columnId = '0198e99f-5b4d-7b3f-b58f-0e675c876ec3';
    expect(UpdateTaskRequestSchema.parse({ version: 3, columnId })).toEqual({
      version: 3,
      columnId,
    });
    expect(UpdateTaskRequestSchema.safeParse({ version: 3, columnId: 'todo' }).success).toBe(false);
  });

  it('requires the column of a task response and lists project columns (UL-280)', () => {
    const { column, ...withoutColumn } = task;
    expect(TaskResponseSchema.safeParse(withoutColumn).success).toBe(false);
    expect(ListBoardColumnsResponseSchema.parse([column])).toEqual([column]);
    expect(
      ListBoardColumnsResponseSchema.safeParse([{ ...column, category: 'BACKLOG' }]).success,
    ).toBe(false);
  });

  it('accepts an assignee id or null and rejects a malformed id (UL-278)', () => {
    const assigneeId = '0198e99f-5b4d-7b3f-b58f-0e675c876ec3';
    expect(UpdateTaskRequestSchema.parse({ version: 1, assigneeId })).toEqual({
      version: 1,
      assigneeId,
    });
    // null is a change (unassign), not an absent field: it satisfies the «at least one field» rule.
    expect(UpdateTaskRequestSchema.parse({ version: 1, assigneeId: null })).toEqual({
      version: 1,
      assigneeId: null,
    });
    expect(UpdateTaskRequestSchema.safeParse({ version: 1, assigneeId: 'ann' }).success).toBe(
      false,
    );
  });

  it('carries the assignee in the task and requires the key', () => {
    const assignee = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'Bob' };
    expect(TaskResponseSchema.parse({ ...task, assignee }).assignee).toEqual(assignee);
    expect(TaskResponseSchema.safeParse({ ...task, assignee: undefined }).success).toBe(false);
  });

  it('describes a 409 carrying the current task', () => {
    const conflict = {
      statusCode: 409,
      code: 'task.version_conflict',
      message: 'The task has been changed by someone else',
      error: 'Conflict',
      task,
    };
    expect(TaskVersionConflictResponseSchema.parse(conflict)).toEqual(conflict);
    expect(
      TaskVersionConflictResponseSchema.safeParse({ ...conflict, task: undefined }).success,
    ).toBe(false);
  });

  it('parses the mention key list, folding duplicates', () => {
    expect(TaskMentionsQuerySchema.parse({ keys: 'WEB-1,WEB-12,WEB-1' })).toEqual({
      keys: ['WEB-1', 'WEB-12'],
    });
  });

  it('rejects an empty, malformed or oversized mention key list', () => {
    for (const keys of ['', 'web-1', 'WEB-1,', 'WEB-0', 'WEB-1 ,WEB-2']) {
      expect(TaskMentionsQuerySchema.safeParse({ keys }).success, keys).toBe(false);
    }
    const keys = (count: number) =>
      Array.from({ length: count }, (_, i) => `WEB-${String(i + 1)}`).join(',');
    expect(TaskMentionsQuerySchema.safeParse({ keys: keys(TASK_MENTIONS_MAX_KEYS) }).success).toBe(
      true,
    );
    expect(
      TaskMentionsQuerySchema.safeParse({ keys: keys(TASK_MENTIONS_MAX_KEYS + 1) }).success,
    ).toBe(false);
  });

  it('accepts priority and a deadline with any offset, and null to clear it (UL-279)', () => {
    expect(
      UpdateTaskRequestSchema.parse({
        version: 3,
        priority: 'URGENT',
        dueAt: '2026-12-20T18:00:00+03:00',
      }),
    ).toEqual({ version: 3, priority: 'URGENT', dueAt: '2026-12-20T18:00:00+03:00' });
    expect(UpdateTaskRequestSchema.parse({ version: 3, dueAt: null })).toEqual({
      version: 3,
      dueAt: null,
    });
    for (const dueAt of [
      '2026-12-20',
      'tomorrow',
      '2026-12-20T18:00:00',
      '9999-12-31T23:59:59-23:59',
      '0000-01-01T00:00:00Z',
    ]) {
      expect(UpdateTaskRequestSchema.safeParse({ version: 3, dueAt }).success).toBe(false);
    }
    expect(UpdateTaskRequestSchema.safeParse({ version: 3, priority: 'CRITICAL' }).success).toBe(
      false,
    );
  });

  it('requires priority and a nullable UTC deadline in the response (UL-279)', () => {
    expect(
      TaskResponseSchema.parse({ ...task, priority: 'HIGH', dueAt: '2026-12-20T15:00:00.000Z' }),
    ).toMatchObject({ priority: 'HIGH', dueAt: '2026-12-20T15:00:00.000Z' });
    expect(TaskResponseSchema.safeParse({ ...task, priority: undefined }).success).toBe(false);
  });

  it('accepts a board with columns and tasks and rejects an empty position (UL-293)', () => {
    const board = {
      columns: [
        {
          ...task.column,
          position: 'a0',
          tasks: [
            {
              id: task.id,
              key: task.key,
              number: task.number,
              title: task.title,
              position: 'a0',
              priority: task.priority,
              assignee: null,
              dueAt: null,
              blockedReason: null,
              version: task.version,
            },
          ],
        },
      ],
    };
    expect(BoardResponseSchema.parse(board)).toEqual(board);
    expect(BoardResponseSchema.parse({ columns: [] })).toEqual({ columns: [] });
    expect(
      BoardResponseSchema.safeParse({ columns: [{ ...board.columns[0], position: '' }] }).success,
    ).toBe(false);
    const [card] = board.columns[0]?.tasks ?? [];
    // A card without its version cannot be moved (UL-296).
    expect(
      BoardResponseSchema.safeParse({
        columns: [{ ...board.columns[0], tasks: [{ ...card, version: undefined }] }],
      }).success,
    ).toBe(false);
    expect(
      BoardResponseSchema.safeParse({
        columns: [{ ...board.columns[0], tasks: [{ ...card, key: 'web-12' }] }],
      }).success,
    ).toBe(false);
  });

  it('accepts a move between two neighbours, at an edge and into an empty column (UL-295)', () => {
    const columnId = '0198e99f-5b4d-7b3f-b58f-0e675c876ec3';
    const beforeId = '0198e99f-5b4d-7b3f-b58f-0e675c876ec4';
    const afterId = '0198e99f-5b4d-7b3f-b58f-0e675c876ec5';
    expect(
      MoveTaskRequestSchema.parse({ toColumnId: columnId, beforeId, afterId, version: 3 }),
    ).toEqual({ toColumnId: columnId, beforeId, afterId, version: 3 });
    expect(
      MoveTaskRequestSchema.parse({ toColumnId: columnId, beforeId, afterId: null, version: 1 }),
    ).toEqual({ toColumnId: columnId, beforeId, afterId: null, version: 1 });
    expect(
      MoveTaskRequestSchema.parse({ toColumnId: columnId, beforeId: null, afterId, version: 1 }),
    ).toEqual({ toColumnId: columnId, beforeId: null, afterId, version: 1 });
    expect(
      MoveTaskRequestSchema.parse({
        toColumnId: columnId,
        beforeId: null,
        afterId: null,
        version: 1,
      }),
    ).toEqual({ toColumnId: columnId, beforeId: null, afterId: null, version: 1 });
  });

  it('rejects a move request without the neighbours or with a stale-shaped version', () => {
    const columnId = '0198e99f-5b4d-7b3f-b58f-0e675c876ec3';
    const beforeId = '0198e99f-5b4d-7b3f-b58f-0e675c876ec4';
    expect(
      MoveTaskRequestSchema.safeParse({ toColumnId: columnId, beforeId, version: 1 }).success,
    ).toBe(false);
    expect(
      MoveTaskRequestSchema.safeParse({
        toColumnId: columnId,
        beforeId,
        afterId: null,
        version: 0,
      }).success,
    ).toBe(false);
    expect(
      MoveTaskRequestSchema.safeParse({
        toColumnId: 'not-a-uuid',
        beforeId,
        afterId: null,
        version: 1,
      }).success,
    ).toBe(false);
  });

  it('answers a move with the task plus its computed position key (UL-295)', () => {
    const moved = { ...task, position: 'a0V' };
    expect(MoveTaskResponseSchema.parse(moved)).toEqual(moved);
    expect(MoveTaskResponseSchema.safeParse({ ...task, position: '' }).success).toBe(false);
    expect(MoveTaskResponseSchema.safeParse(task).success).toBe(false);
  });

  it('accepts a my-work task row and rejects a malformed one (UL-310)', () => {
    const myTask = {
      id: task.id,
      key: task.key,
      number: task.number,
      title: task.title,
      status: task.status,
      column: task.column,
      priority: task.priority,
      dueAt: '2026-12-31T12:00:00.000Z',
      project: { key: 'WEB', name: 'Website' },
    };
    expect(ListMyTasksResponseSchema.parse([myTask])).toEqual([myTask]);
    expect(
      ListMyTasksResponseSchema.safeParse([{ ...myTask, project: { key: 'WEB' } }]).success,
    ).toBe(false);
    expect(ListMyTasksResponseSchema.safeParse([{ ...myTask, key: 'web-12' }]).success).toBe(false);
  });
});

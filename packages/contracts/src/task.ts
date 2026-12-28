import { z } from 'zod';
import { HttpErrorResponse } from './errors.js';
import { ProjectKeyParamsSchema } from './project.js';
import { ChecklistItemSchema } from './task-checklist.js';
import { TaskFileSchema } from './task-file.js';

export const TASK_TITLE_MAX_LENGTH = 80;
export const TASK_DESCRIPTION_MAX_LENGTH = 1_000;

const NUL = '\u0000';

/** Shared task title rules: trimmed, non-empty, limited length, no NUL. */
export const TaskTitleSchema = z
  .string()
  .trim()
  .min(1)
  .max(TASK_TITLE_MAX_LENGTH)
  .refine((title) => !title.includes(NUL), {
    error: 'Title must not contain a null character',
    params: { code: 'validation.null_character' },
  });

/** Shared task description rules: trimmed, limited length, no NUL. */
export const TaskDescriptionSchema = z
  .string()
  .trim()
  .max(TASK_DESCRIPTION_MAX_LENGTH)
  .refine((description) => !description.includes(NUL), {
    error: 'Description must not contain a null character',
    params: { code: 'validation.null_character' },
  });

export const TASK_BLOCKED_REASON_MAX_LENGTH = 500;

/** Why a task is blocked (UL-304): trimmed, non-empty, limited length, no NUL. Plain text. */
export const TaskBlockedReasonSchema = z
  .string()
  .trim()
  .min(1)
  .max(TASK_BLOCKED_REASON_MAX_LENGTH)
  .refine((reason) => !reason.includes(NUL), {
    error: 'Blocked reason must not contain a null character',
    params: { code: 'validation.null_character' },
  });

/** Task urgency (UL-279), from least to most urgent. New tasks start at `MEDIUM`. */
export const TaskPrioritySchema = z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']);

export type TaskPriority = z.infer<typeof TaskPrioritySchema>;

/**
 * A task deadline (UL-279): an instant, date and time, not a calendar day. The client sends it
 * with any UTC offset; the server stores and answers it in UTC with millisecond precision. A
 * task is overdue when `dueAt` is in the past — an instant comparison that needs no time zone;
 * the client only formats the instant in the reader's zone.
 */
export const TaskDueAtSchema = z.iso.datetime({ offset: true }).refine(
  (value) => {
    // Bounded in UTC: an edge offset can push year 9999 into 10000, which ISO strings and the
    // card cannot render, and Postgres rejects year 0.
    const year = new Date(value).getUTCFullYear();
    return year >= 1970 && year <= 9999;
  },
  { error: 'Due date is out of range', params: { code: 'validation.invalid_value' } },
);

/**
 * Body of `POST /workspaces/:slug/projects/:key/tasks`. `sourceMessageId` links the task to the
 * message it was created from (UL-283): the creator must be able to read that message's channel,
 * and the server — not the client — decides what the link means.
 *
 * `assigneeId` (UL-1022) follows the rule of the PATCH: an active member of the project, or a 400
 * `task.assignee_not_member`.
 *
 * `clientRequestId` makes the call idempotent (UL-1022): a repeat with the same id and content
 * returns the task made by the first call, as it is now, and the same id with other content is
 * refused (`TaskKeyUsedResponseSchema`). Without it every call makes a new task. Both take `null`
 * too, which generated clients may send for an unset field.
 */
export const CreateTaskRequestSchema = z.object({
  title: TaskTitleSchema,
  description: TaskDescriptionSchema.default(''),
  sourceMessageId: z.uuidv7().optional(),
  assigneeId: z.uuid().nullish(),
  clientRequestId: z.uuid().nullish(),
});

export type CreateTaskRequest = z.infer<typeof CreateTaskRequestSchema>;

/** The fields `PATCH /workspaces/:slug/projects/:key/tasks/:taskKey` may change. */
export const UPDATE_TASK_FIELDS = [
  'title',
  'description',
  'columnId',
  'priority',
  'dueAt',
  'assigneeId',
  'blockedReason',
] as const;

/**
 * Body of `PATCH /workspaces/:slug/projects/:key/tasks/:taskKey` (UL-461). `version` is the
 * optimistic-locking token: it must equal the version the client read, or the answer is a 409
 * carrying the current task. At least one editable field must be present — an empty patch is a
 * client bug, not a no-op.
 */
export const UpdateTaskRequestSchema = z
  .strictObject({
    version: z.number().int().min(1).max(2_147_483_647),
    title: TaskTitleSchema.optional(),
    description: TaskDescriptionSchema.optional(),
    /**
     * The status of the task (UL-280): one of the board columns of the task's own project, as
     * `GET …/projects/:key/columns` lists them. A column of another project is a 400
     * `task.column_not_in_project`, never a silent move across projects.
     */
    columnId: z.uuid().optional(),
    /**
     * UL-278: the new assignee, `null` to unassign. The server accepts only an active member of
     * the task's project (`task.assignee_not_member` otherwise).
     */
    assigneeId: z.uuid().nullable().optional(),
    priority: TaskPrioritySchema.optional(),
    /** `null` removes the deadline. */
    dueAt: TaskDueAtSchema.nullable().optional(),
    /** UL-304: why the task is blocked; `null` unblocks it. */
    blockedReason: TaskBlockedReasonSchema.nullable().optional(),
  })
  .refine((body) => UPDATE_TASK_FIELDS.some((field) => body[field] !== undefined), {
    error: 'At least one field must be provided',
    params: { code: 'validation.empty_update' },
  });

export type UpdateTaskRequest = z.infer<typeof UpdateTaskRequestSchema>;

/** Display status of a task in this first slice: the category of its board column. */
export const TaskStatusSchema = z.enum(['TODO', 'IN_PROGRESS', 'REVIEW', 'DONE']);

export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/**
 * A board column of a project as the task card shows it (UL-280): the status a task is in. The
 * `category` drives the colour and the semantics (UL-306 lets several columns share one); the
 * `name` is what the reader sees.
 */
export const BoardColumnSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  category: TaskStatusSchema,
});

export type BoardColumn = z.infer<typeof BoardColumnSchema>;

/**
 * `GET /workspaces/:slug/projects/:key/columns` (UL-280): the columns a task of the project may
 * be moved to, in board order (by `position`, UL-293).
 */
export const ListBoardColumnsResponseSchema = z.array(BoardColumnSchema);

export type ListBoardColumnsResponse = z.infer<typeof ListBoardColumnsResponseSchema>;

/**
 * The public key (`WEB-12`) is rendered from the immutable project key and the project-local
 * number; the database stores the parts, never the composite string (ADR-0003).
 */
export const TASK_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}-[1-9]\d*$/;

/**
 * The source discussion of a task created from a message (UL-283), as the requesting user may
 * see it. `authorName` and `preview` are `null` when the message is soft-deleted, which `deleted`
 * says; the link then lands on a tombstone.
 *
 * To a reader who may not read the channel now the block says only that there is a source: both ids,
 * the author and the text are `null` and `deleted` is `false`, whatever became of the message
 * (UL-884), as for a decision (`DecisionSourceMessageSchema`).
 */
export const TaskSourceMessageSchema = z
  .object({
    /** `null` exactly when `channelReadable` is false. */
    messageId: z.uuidv7().nullable(),
    /** `null` exactly when `channelReadable` is false. */
    channelId: z.uuidv7().nullable(),
    authorName: z.string().nullable(),
    preview: z.string().nullable(),
    deleted: z.boolean(),
    /**
     * Whether the requesting user may read the source channel right now. The card offers the
     * channel link only when this is true.
     */
    channelReadable: z.boolean(),
  })
  .refine(
    ({ channelReadable, messageId, channelId, authorName, preview, deleted }) =>
      channelReadable
        ? messageId !== null && channelId !== null
        : messageId === null &&
          channelId === null &&
          authorName === null &&
          preview === null &&
          !deleted,
    { error: 'A source has its ids exactly when its channel is readable' },
  );

export type TaskSourceMessage = z.infer<typeof TaskSourceMessageSchema>;

/**
 * The discussion thread of a task (UL-288), as the requesting user may see it. A thread lives in
 * a channel, so it follows the channel's read rule: without it the card gets only `readable: false`
 * and offers neither reading nor replying.
 */
export const TaskThreadSchema = z.discriminatedUnion('readable', [
  z.object({ readable: z.literal(true), rootId: z.uuidv7(), channelId: z.uuidv7() }),
  z.object({ readable: z.literal(false) }),
]);

export type TaskThread = z.infer<typeof TaskThreadSchema>;

/** A person shown on the card: the assignee (UL-278) — id plus the display name. */
export const TaskPersonSchema = z.object({ id: z.uuid(), name: z.string() });

export type TaskPerson = z.infer<typeof TaskPersonSchema>;

/**
 * `before` / `after` of a `TaskEvent` of kind `ASSIGNEE` (UL-278), like Jira's `from`/`fromString`:
 * the id and the name as it was at the time of the change, so the history still reads after the
 * person is renamed or leaves the project. `null` means «nobody».
 */
export const TaskAssigneeEventValueSchema = TaskPersonSchema.nullable();

export type TaskAssigneeEventValue = z.infer<typeof TaskAssigneeEventValueSchema>;

/**
 * `GET /workspaces/:slug/projects/:key/assignees` (UL-278): the people a task of the project may
 * be assigned to — its active members, ordered by name. The PATCH applies the same rule.
 */
export const ListTaskAssigneesResponseSchema = z.array(TaskPersonSchema);

export type ListTaskAssigneesResponse = z.infer<typeof ListTaskAssigneesResponseSchema>;

export const TaskResponseSchema = z.object({
  id: z.uuidv7(),
  key: z.string().regex(TASK_KEY_PATTERN),
  number: z.number().int().positive(),
  title: z.string(),
  description: z.string(),
  /** The category of `column`, kept for clients that only colour the status (UL-284). */
  status: TaskStatusSchema,
  /** The board column the task is in: its status with the column's own name (UL-280). */
  column: BoardColumnSchema,
  author: z.object({ id: z.uuid(), name: z.string() }),
  /** UL-278: who does the task, `null` for nobody. */
  assignee: TaskPersonSchema.nullable(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime(),
  priority: TaskPrioritySchema,
  /** The deadline in UTC, or `null` when the task has none (UL-279). */
  dueAt: z.iso.datetime().nullable(),
  /** UL-304: why the task is blocked, `null` when it is not. */
  blockedReason: z.string().nullable(),
  /**
   * Resolved per requesting user, so only the single-task route fills it (`Task_getByKey`);
   * the list leaves it out rather than pay one channel access check per row.
   */
  sourceMessage: TaskSourceMessageSchema.nullable().optional(),
  /**
   * The checklist in its display order (UL-281). Like `sourceMessage`, only the single-task
   * answers fill it (`Task_getByKey` and `Task_update`); the list leaves it out.
   */
  checklist: z.array(ChecklistItemSchema).optional(),
  /**
   * The task's discussion thread (UL-288), `null` when it has none. Like `sourceMessage`, only the
   * single-task route resolves it for the requesting user.
   */
  thread: TaskThreadSchema.nullable().optional(),
  /**
   * Files attached to the task (UL-286), in the attach order. Like `checklist`, only the
   * single-task answers fill it (`Task_getByKey`); the list leaves it out.
   */
  files: z.array(TaskFileSchema).optional(),
});

export type TaskResponse = z.infer<typeof TaskResponseSchema>;

/**
 * A board position (UL-293): a fractional-indexing key. Keys compare byte-wise (`COLLATE "C"`,
 * ADR-0003); the board answer is already in that order. A client needs it only to place the card
 * of a `task:moved` event (UL-299).
 */
export const BoardPositionSchema = z.string().min(1);

/** A task as a board card shows it (UL-293): what the card needs, without the full task. */
export const BoardTaskSchema = z.object({
  id: z.uuidv7(),
  key: z.string().regex(TASK_KEY_PATTERN),
  number: z.number().int().positive(),
  title: z.string(),
  position: BoardPositionSchema,
  priority: TaskPrioritySchema,
  assignee: TaskPersonSchema.nullable(),
  dueAt: z.iso.datetime().nullable(),
  /** UL-304: why the task is blocked, `null` when it is not: the card carries the mark. */
  blockedReason: z.string().nullable(),
  /** The task's optimistic lock: a move from the board sends it back (UL-296). */
  version: z.number().int().positive(),
});

export type BoardTask = z.infer<typeof BoardTaskSchema>;

/** A board column with its tasks, in `position` order (UL-293). */
export const BoardColumnWithTasksSchema = BoardColumnSchema.extend({
  position: BoardPositionSchema,
  tasks: z.array(BoardTaskSchema),
});

export type BoardColumnWithTasks = z.infer<typeof BoardColumnWithTasksSchema>;

/**
 * `GET /workspaces/:slug/projects/:key/board` (UL-293): the project's columns in `position`
 * order, each with its tasks in `position` order.
 */
export const BoardResponseSchema = z.object({
  columns: z.array(BoardColumnWithTasksSchema),
});

export type BoardResponse = z.infer<typeof BoardResponseSchema>;

/**
 * Body of `POST /workspaces/:slug/projects/:key/tasks/:taskKey/move` (UL-295): the card lands
 * in `toColumnId` between the `beforeId` and `afterId` task rows — a null side is the start or
 * the end of the column, both nulls mean an empty column. The client names the slot by the
 * neighbours it saw; the server computes the `position` key itself, so a client never writes a
 * key. `version` is the optimistic lock, the same rule as the PATCH: a stale value gets a 409
 * and changes nothing.
 */
export const MoveTaskRequestSchema = z.strictObject({
  toColumnId: z.uuidv7(),
  beforeId: z.uuidv7().nullable(),
  afterId: z.uuidv7().nullable(),
  version: z.number().int().min(1).max(2_147_483_647),
});

export type MoveTaskRequest = z.infer<typeof MoveTaskRequestSchema>;

/**
 * The answer to a move (UL-295): the detail-quality task plus the `position` key the server
 * placed it at, so the board can order the card without refetching it.
 */
export const MoveTaskResponseSchema = TaskResponseSchema.extend({
  position: BoardPositionSchema,
});

export type MoveTaskResponse = z.infer<typeof MoveTaskResponseSchema>;

export const ListTasksResponseSchema = z.array(TaskResponseSchema);

export type ListTasksResponse = z.infer<typeof ListTasksResponseSchema>;

/**
 * `409` of the task PATCH when the client's `version` is stale: the error envelope plus the
 * canonical current task, so the client can show what the edit would have overwritten without a
 * second request (UL-461).
 */
export const TaskVersionConflictResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(409),
  code: z.literal('task.version_conflict'),
  task: TaskResponseSchema,
});

export type TaskVersionConflictResponse = z.infer<typeof TaskVersionConflictResponseSchema>;

/**
 * `409` of the task creation when its `clientRequestId` has already made a task that this request
 * may not get back: it was made of other content, or its author cannot read it any more. `taskKey`
 * is that task while the author can read it, so that a client can say which one exists.
 */
export const TaskKeyUsedResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(409),
  code: z.literal('task.client_request_id_reused'),
  taskKey: z.string().regex(TASK_KEY_PATTERN).nullable(),
});

export type TaskKeyUsedResponse = z.infer<typeof TaskKeyUsedResponseSchema>;

/**
 * Path params of `GET /workspaces/:slug/projects/:key/tasks/:taskKey` (UL-276). The task key
 * carries its own copy of the project key (`WEB-12`): the service checks it matches the project
 * of the route, so `/projects/WEB/tasks/PL-12` is a 404, not another project's task.
 */
export const TaskKeySchema = z.string().regex(TASK_KEY_PATTERN, {
  error: 'Expected a task key like WEB-12',
});

export const TaskKeyParamsSchema = ProjectKeyParamsSchema.extend({ taskKey: TaskKeySchema });

export type TaskKeyParams = z.infer<typeof TaskKeyParamsSchema>;

/** Path params of one checklist item route (UL-281): the task key plus the item id. */
export const ChecklistItemParamsSchema = TaskKeyParamsSchema.extend({ itemId: z.uuidv7() });

export type ChecklistItemParams = z.infer<typeof ChecklistItemParamsSchema>;

/** Path params of one pull request of a task (UL-334), by the `id` of the list. */
export const TaskPullRequestParamsSchema = TaskKeyParamsSchema.extend({
  pullRequestId: z.uuid(),
});

export type TaskPullRequestParams = z.infer<typeof TaskPullRequestParamsSchema>;

/**
 * Path params of the task file routes (UL-286):
 * `/workspaces/:slug/projects/:key/tasks/:taskKey/files/:fileId`.
 */
export const TaskFileParamsSchema = TaskKeyParamsSchema.extend({ fileId: z.uuid() });

export type TaskFileParams = z.infer<typeof TaskFileParamsSchema>;

/**
 * Path params of the linked-message routes (UL-287):
 * `/workspaces/:slug/projects/:key/tasks/:taskKey/linked-messages/:messageId`.
 */
export const TaskLinkedMessageParamsSchema = TaskKeyParamsSchema.extend({
  messageId: z.uuidv7(),
});

export type TaskLinkedMessageParams = z.infer<typeof TaskLinkedMessageParamsSchema>;

/**
 * One message linked to a task (UL-287), as the requesting user may see it. The link stores
 * only the ids; the author and the text are read at request time, so an edit shows up on the
 * card and a soft delete turns the row into a tombstone (`deleted`, no author, no preview). A
 * message in a channel the user cannot read is never part of a response — not even as a count.
 */
export const TaskLinkedMessageSchema = z.object({
  messageId: z.uuidv7(),
  channelId: z.uuidv7(),
  authorName: z.string().nullable(),
  preview: z.string().nullable(),
  deleted: z.boolean(),
  linkedAt: z.iso.datetime(),
});

export type TaskLinkedMessage = z.infer<typeof TaskLinkedMessageSchema>;

/** `GET …/tasks/:taskKey/linked-messages`: the readable links, oldest link first. */
export const ListTaskLinkedMessagesResponseSchema = z.array(TaskLinkedMessageSchema);

export type ListTaskLinkedMessagesResponse = z.infer<typeof ListTaskLinkedMessagesResponseSchema>;

/** The most task keys one mention lookup may ask for (UL-291): a screenful of messages. */
export const TASK_MENTIONS_MAX_KEYS = 100;

/**
 * Query of `GET /workspaces/:slug/projects/:key/tasks/mentions` (UL-291): the task keys of one
 * project, comma-separated (`keys=WEB-1,WEB-12`). Every key must be a well-formed task key;
 * duplicates are folded, so the limit counts distinct keys.
 */
export const TaskMentionsQuerySchema = z.object({
  keys: z
    .string()
    .transform((keys) => [...new Set(keys.split(','))])
    .pipe(z.array(TaskKeySchema).min(1).max(TASK_MENTIONS_MAX_KEYS)),
});

/** The query as the client writes it (one string), before parsing. */
export type TaskMentionsQueryInput = z.input<typeof TaskMentionsQuerySchema>;
export type TaskMentionsQuery = z.output<typeof TaskMentionsQuerySchema>;

/** What a mention shows of a task: its key, title and status, nothing else. */
export const TaskMentionSchema = z.object({
  key: z.string().regex(TASK_KEY_PATTERN),
  title: z.string(),
  status: TaskStatusSchema,
});

export type TaskMention = z.infer<typeof TaskMentionSchema>;

/**
 * The tasks found among the asked keys, in number order. A key with no task and a key the
 * caller may not read are both simply absent: the answer never tells them apart.
 */
export const TaskMentionsResponseSchema = z.array(TaskMentionSchema);

export type TaskMentionsResponse = z.infer<typeof TaskMentionsResponseSchema>;

/**
 * A task of the "My work" section (UL-310): what the grouped list shows of a task the user is
 * assigned to. The project comes with its `key` and `name` because the section groups by project
 * on the client, so a flat row must carry both. Unlike `TaskResponse`, there is no `version` or
 * description — the row is a link into the task card, not an editable copy.
 */
export const MyTaskSchema = z.object({
  id: z.uuidv7(),
  key: z.string().regex(TASK_KEY_PATTERN),
  number: z.number().int().positive(),
  title: z.string(),
  status: TaskStatusSchema,
  column: BoardColumnSchema,
  priority: TaskPrioritySchema,
  dueAt: z.iso.datetime().nullable(),
  project: z.object({ key: z.string(), name: z.string() }),
});

export type MyTask = z.infer<typeof MyTaskSchema>;

/**
 * `GET /workspaces/:slug/my-tasks` (UL-310): the open tasks (columns of a category other than
 * `DONE`) assigned to the caller in every project of the workspace they belong to. A project the
 * caller is not a member of contributes nothing, whatever their workspace role.
 */
export const ListMyTasksResponseSchema = z.array(MyTaskSchema);

export type ListMyTasksResponse = z.infer<typeof ListMyTasksResponseSchema>;

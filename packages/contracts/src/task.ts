import { z } from 'zod';
import { HttpErrorResponse } from './errors.js';
import { ProjectKeyParamsSchema } from './project.js';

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

/**
 * Body of `POST /workspaces/:slug/projects/:key/tasks`. `sourceMessageId` links the task to the
 * message it was created from (UL-283): the creator must be able to read that message's channel,
 * and the server — not the client — decides what the link means.
 */
export const CreateTaskRequestSchema = z.object({
  title: TaskTitleSchema,
  description: TaskDescriptionSchema.default(''),
  sourceMessageId: z.uuidv7().optional(),
});

export type CreateTaskRequest = z.infer<typeof CreateTaskRequestSchema>;

/** The fields `PATCH /workspaces/:slug/projects/:key/tasks/:taskKey` may change. */
export const UPDATE_TASK_FIELDS = ['title', 'description'] as const;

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
 * The public key (`WEB-12`) is rendered from the immutable project key and the project-local
 * number; the database stores the parts, never the composite string (ADR-0003).
 */
export const TASK_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}-[1-9]\d*$/;

/**
 * The source discussion of a task created from a message (UL-283), as the requesting user may
 * see it. `authorName` and `preview` are `null` when the message is soft-deleted or the user's
 * access to its channel ended after the task was created: the link target stays, the text does
 * not leak. `deleted` tells the card which of the two placeholders to show.
 */
export const TaskSourceMessageSchema = z.object({
  messageId: z.uuidv7(),
  channelId: z.uuidv7(),
  authorName: z.string().nullable(),
  preview: z.string().nullable(),
  deleted: z.boolean(),
  /**
   * Whether the requesting user may read the source channel right now. The card offers the
   * channel link only when this is true: a deleted message still sits in a readable channel,
   * but without access the link would land on a dead end.
   */
  channelReadable: z.boolean(),
});

export type TaskSourceMessage = z.infer<typeof TaskSourceMessageSchema>;

export const TaskResponseSchema = z.object({
  id: z.uuidv7(),
  key: z.string().regex(TASK_KEY_PATTERN),
  number: z.number().int().positive(),
  title: z.string(),
  description: z.string(),
  status: TaskStatusSchema,
  author: z.object({ id: z.uuid(), name: z.string() }),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime(),
  /**
   * Resolved per requesting user, so only the single-task route fills it (`Task_getByKey`);
   * the list leaves it out rather than pay one channel access check per row.
   */
  sourceMessage: TaskSourceMessageSchema.nullable().optional(),
});

export type TaskResponse = z.infer<typeof TaskResponseSchema>;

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
 * Path params of `GET /workspaces/:slug/projects/:key/tasks/:taskKey` (UL-276). The task key
 * carries its own copy of the project key (`WEB-12`): the service checks it matches the project
 * of the route, so `/projects/WEB/tasks/PL-12` is a 404, not another project's task.
 */
export const TaskKeySchema = z.string().regex(TASK_KEY_PATTERN, {
  error: 'Expected a task key like WEB-12',
});

export const TaskKeyParamsSchema = ProjectKeyParamsSchema.extend({ taskKey: TaskKeySchema });

export type TaskKeyParams = z.infer<typeof TaskKeyParamsSchema>;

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

import { z } from 'zod';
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

/** Body of `POST /workspaces/:slug/projects/:key/tasks`. */
export const CreateTaskRequestSchema = z.object({
  title: TaskTitleSchema,
  description: TaskDescriptionSchema.default(''),
});

export type CreateTaskRequest = z.infer<typeof CreateTaskRequestSchema>;

/** Display status of a task in this first slice: the category of its board column. */
export const TaskStatusSchema = z.enum(['TODO', 'IN_PROGRESS', 'REVIEW', 'DONE']);

export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/**
 * The public key (`WEB-12`) is rendered from the immutable project key and the project-local
 * number; the database stores the parts, never the composite string (ADR-0003).
 */
export const TASK_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}-[1-9]\d*$/;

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
});

export type TaskResponse = z.infer<typeof TaskResponseSchema>;

export const ListTasksResponseSchema = z.array(TaskResponseSchema);

export type ListTasksResponse = z.infer<typeof ListTasksResponseSchema>;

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

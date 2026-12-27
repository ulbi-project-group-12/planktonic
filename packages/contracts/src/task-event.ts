import { z } from 'zod';

/** Most events one history page returns, and its default page size (UL-282). */
export const TASK_EVENTS_PAGE_LIMIT = 50;

/** Largest value of a Postgres `bigint`, the type of `task_events.id`. */
const EVENT_ID_MAX = 2n ** 63n - 1n;

/** A `task_events.id` on the wire: a decimal string, because the id is a `bigint`. */
export const TaskEventIdSchema = z
  .string()
  .regex(/^[1-9][0-9]*$/, 'Expected a positive integer')
  .max(19)
  // zod runs every check even after the regex fails, so the refine tests the digits again before
  // `BigInt` (which throws on anything else).
  .refine((value) => !/^[0-9]+$/.test(value) || BigInt(value) <= EVENT_ID_MAX, 'Out of range');

/**
 * Who made a change. `USER` events carry the person; `GITHUB` (automatic transitions from a
 * webhook, phase 10) and `SYSTEM` events have no human author.
 */
export const TaskEventActorTypeSchema = z.enum(['USER', 'GITHUB', 'SYSTEM']);

export type TaskEventActorType = z.infer<typeof TaskEventActorTypeSchema>;

/**
 * One row of a task's history (UL-282), one field change per row.
 *
 * - `kind` names the changed field (`TITLE`, `DESCRIPTION`, `STATUS`, `ASSIGNEE`, `DUE`, …). It is
 *   an open string on purpose: a newer server may write a kind an older client does not know yet,
 *   and the client shows such a row with a generic label instead of failing.
 * - `before` / `after` are the values as text for display, saved when the change was made — not
 *   ids to look up again: the assignee or the column could have been renamed or deleted since.
 *   `null` means "no value" (an unset due date or assignee).
 * - `actor` is the person for `USER` events and `null` otherwise.
 * - `pullRequest` is the pull request behind a `GITHUB` event. `null` when there is none (any more)
 *   or when the reader may not see its repository; an older server does not send the field. The
 *   title is text from GitHub, never markup.
 * - `deliveryId` is always `null`: the GitHub delivery behind a `GITHUB` event is for the server
 *   only. The field stays, because installed apps require it.
 */
export const TaskEventResponseSchema = z.object({
  id: TaskEventIdSchema,
  kind: z.string().min(1),
  actorType: TaskEventActorTypeSchema,
  actor: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  deliveryId: z.string().nullable(),
  before: z.string().nullable(),
  after: z.string().nullable(),
  createdAt: z.iso.datetime(),
  pullRequest: z
    .object({ number: z.number().int().positive(), title: z.string(), url: z.string() })
    .nullable()
    .optional(),
});

export type TaskEventResponse = z.infer<typeof TaskEventResponseSchema>;

/**
 * Query of `GET …/tasks/:taskKey/events`. Every field arrives as a string; the schema checks the
 * digits itself instead of coercing, as the message history query does.
 *
 * - `beforeId`: only events with a smaller id — the cursor of the previous page's `nextCursor`.
 *   Absent: the newest page.
 * - `limit`: page size, `1..TASK_EVENTS_PAGE_LIMIT`, default `TASK_EVENTS_PAGE_LIMIT`.
 *
 * Unknown keys are dropped, not rejected: caches and proxies add their own.
 */
export const ListTaskEventsQuerySchema = z.object({
  beforeId: TaskEventIdSchema.optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]*$/, 'limit must be a positive integer')
    .max(3)
    .transform(Number)
    .pipe(z.number().max(TASK_EVENTS_PAGE_LIMIT))
    .default(TASK_EVENTS_PAGE_LIMIT),
});

/** The query as the client writes it (strings), before parsing. */
export type ListTaskEventsQueryInput = z.input<typeof ListTaskEventsQuerySchema>;
/** The parsed query: `limit` is a number with its default applied. */
export type ListTaskEventsQuery = z.output<typeof ListTaskEventsQuerySchema>;

/**
 * One page of a task's history, newest first. `nextCursor` is the `beforeId` of the next (older)
 * page, or `null` when this page reaches the first event.
 */
export const ListTaskEventsResponseSchema = z.object({
  events: z.array(TaskEventResponseSchema),
  nextCursor: TaskEventIdSchema.nullable(),
});

export type ListTaskEventsResponse = z.infer<typeof ListTaskEventsResponseSchema>;

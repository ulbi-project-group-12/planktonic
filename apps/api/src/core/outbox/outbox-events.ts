import type { JobsOptions } from 'bullmq';
import { z } from 'zod';
import { QUEUES, type QueueName } from '../queue/queue-names.js';

/** Where the relay puts an event: the queue and the job name its processor sees. */
export interface OutboxRoute<Schema extends z.ZodType = z.ZodType> {
  queue: QueueName;
  job: string;
  /** Checked by OutboxService.add, so a malformed payload fails the writer's transaction. */
  payload: Schema;
  /** Job options the relay adds with (attempts, backoff); `jobId` is always the outbox id. */
  options?: Omit<JobsOptions, 'jobId'>;
}

const person = z.object({ id: z.uuid(), name: z.string() });

/**
 * `task.assigned` (UL-292): everything the assignment notification (UL-345) needs, so it never
 * reads the task back. `version` is the task version the change produced: one change, one
 * version, so `dedupeKey` (`task.assigned:<taskId>:<version>`) names this assignment and nothing
 * else — UL-345 deduplicates the notification on it. Self-assignment is written too
 * (`assignedBy.id === assignee.id`); whether to notify is UL-345's rule (architecture §11: an
 * author is not notified of their own action).
 */
export const TaskAssignedPayloadSchema = z.object({
  dedupeKey: z.string().min(1),
  task: z.object({
    id: z.uuid(),
    key: z.string().min(1),
    title: z.string(),
    version: z.number().int().positive(),
  }),
  project: z.object({ id: z.uuid(), key: z.string().min(1) }),
  workspaceId: z.uuid(),
  assignee: person,
  previousAssignee: person.nullable(),
  assignedBy: person,
  assignedAt: z.iso.datetime(),
});

export type TaskAssignedPayload = z.infer<typeof TaskAssignedPayloadSchema>;

function route<Schema extends z.ZodType>(r: OutboxRoute<Schema>): OutboxRoute<Schema> {
  return r;
}

/**
 * Event type → queue, in one place (UL-256). A new reliable side effect:
 * 1. add its type here with the queue, the job name and the payload schema (the queue in `QUEUES`);
 * 2. write it with `OutboxService.add(tx, type, payload)` inside the transaction of the change;
 * 3. its processor in `WorkerModule` receives the payload as `job.data` and `job.id` = outbox id.
 *
 * The worker registers every queue named here (worker.module.ts), so the relay can reach it. A
 * type removed from here while rows of it still wait is not lost: the relay skips types it does
 * not know, and the rows wait for a release that knows them.
 */
export const OUTBOX_EVENTS = {
  /** Diagnostic (UL-256): the debug.ping job, enqueued through the outbox instead of directly. */
  'debug.ping': route({
    queue: QUEUES.debugPing,
    job: 'ping',
    payload: z.object({ requestedBy: z.string().min(1), requestedAt: z.iso.datetime() }),
  }),
  /** A task got a new assignee (UL-292), written in the transaction of the change. */
  'task.assigned': route({
    queue: QUEUES.taskAssigned,
    job: 'assigned',
    payload: TaskAssignedPayloadSchema,
  }),
  /**
   * An image passed `complete` (UL-266): the worker writes its previews and sets it READY. Three
   * attempts with backoff for S3 or Redis hiccups; an image it cannot decode fails at once.
   */
  'file.uploaded': route({
    queue: QUEUES.filesProcess,
    job: 'preview',
    payload: z.object({ fileId: z.uuid() }),
    options: { attempts: 3, backoff: { type: 'exponential', delay: 5_000 } },
  }),
} as const;

export type OutboxEventType = keyof typeof OUTBOX_EVENTS;

export type OutboxPayload<Type extends OutboxEventType> = z.input<
  (typeof OUTBOX_EVENTS)[Type]['payload']
>;

export function isOutboxEventType(type: string): type is OutboxEventType {
  return Object.hasOwn(OUTBOX_EVENTS, type);
}

/** The queues the relay writes to, each once. */
export function outboxQueues(): QueueName[] {
  return [...new Set(Object.values(OUTBOX_EVENTS).map((r) => r.queue))];
}

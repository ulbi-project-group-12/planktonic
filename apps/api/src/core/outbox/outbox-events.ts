import type { DeduplicationOptions, JobsOptions } from 'bullmq';
import { z } from 'zod';
import { QUEUES, type QueueName } from '../queue/queue-names.js';

/** Where the relay puts an event: the queue and the job name its processor sees. */
export interface OutboxRoute<Schema extends z.ZodType = z.ZodType> {
  queue: QueueName;
  job: string;
  /** Checked by OutboxService.add, so a malformed payload fails the writer's transaction. */
  payload: Schema;
  /** Job options the relay adds with (attempts, backoff); `jobId` is always the outbox id. */
  options?: Omit<JobsOptions, 'jobId' | 'deduplication'>;
  /** Rows with the same id share a job while it waits. Without it every row gets its own. */
  deduplication?(payload: z.output<Schema>): DeduplicationOptions;
}

const person = z.object({ id: z.uuid(), name: z.string() });

/**
 * `task.assigned` (UL-292): who gave the task to whom. `version` is the task version the change
 * produced: one change, one version, so `dedupeKey` (`task.assigned:<taskId>:<version>`) names this
 * assignment and nothing else. The notification (UL-345) has a key of its own, made of the outbox
 * id (docs/notifications.md), and reads the task again: it may have changed since. Self-assignment
 * is written too (`assignedBy.id === assignee.id`); `notify()` drops it (rule A1).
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

/**
 * `task.blocked` (UL-305): a task that was not blocked became blocked, and its assignee is not the
 * one who blocked it; what the `task_blocked` notification (UL-345) needs. No blocking reason: an
 * outbox row and a Redis job would keep it after the person lost the project. `dedupeKey`
 * (`task.blocked:<taskId>:<version>`) names one block: blocking again is a new version. The
 * notification's own key is made of the outbox id, as for `task.assigned`.
 */
export const TaskBlockedPayloadSchema = z.object({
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
  blockedBy: person,
  blockedAt: z.iso.datetime(),
});

export type TaskBlockedPayload = z.infer<typeof TaskBlockedPayloadSchema>;

/**
 * `task.due_soon` (UL-309): the task is due within 24 hours; `assignee` is who had it at scan time.
 * `dedupeKey` is `due:<taskId>:<UTC date of dueAt>` (docs/notifications.md). It does not name the
 * assignee: a new one gets an event with the same key, unique per user in UL-345.
 */
export const TaskDueSoonPayloadSchema = z.object({
  dedupeKey: z.string().min(1),
  task: z.object({ id: z.uuid(), key: z.string().min(1), title: z.string() }),
  project: z.object({ id: z.uuid(), key: z.string().min(1) }),
  workspaceId: z.uuid(),
  assignee: person,
  dueAt: z.iso.datetime(),
});

export type TaskDueSoonPayload = z.infer<typeof TaskDueSoonPayloadSchema>;

/**
 * `mention.created` (UL-341): the people a message newly mentions (on send, or on an edit that
 * names someone new), written with their `mentions` rows in the message's transaction. The
 * worker calls `NotificationService.notify()` once per recipient with `dedupeKey =
 * mention:<messageId>` (docs/notifications.md), so a retried job or a later edit that mentions the
 * same person again writes no second row. `authorId` is the actor: never notified (rule A1).
 */
export const MentionCreatedPayloadSchema = z.object({
  messageId: z.uuid(),
  channelId: z.uuid(),
  workspaceId: z.uuid(),
  /** The thread root of a reply; `null` for a channel message. */
  parentId: z.uuid().nullable(),
  authorId: z.uuid(),
  recipients: z.array(z.object({ userId: z.uuid(), kind: z.enum(['USER', 'HERE']) })).min(1),
});

export type MentionCreatedPayload = z.infer<typeof MentionCreatedPayloadSchema>;

/**
 * `thread.reply.created` (UL-347): somebody replied in a thread, written in the reply's transaction.
 * It only opens the digest window of that thread; whom to notify, and of how many replies, is read
 * when the window closes. A standup answer (UL-373) writes none: a standup day would otherwise
 * notify the whole team.
 */
export const ThreadReplyCreatedPayloadSchema = z.object({
  rootMessageId: z.uuid(),
  replyId: z.uuid(),
});

export type ThreadReplyCreatedPayload = z.infer<typeof ThreadReplyCreatedPayloadSchema>;

/**
 * `notification.created` (UL-356): a notification was written, of any type; the delivery step
 * decides if it leaves the app. The id only: what it says is read right before a send.
 */
export const NotificationCreatedPayloadSchema = z.object({ notificationId: z.uuid() });

export type NotificationCreatedPayload = z.infer<typeof NotificationCreatedPayloadSchema>;

/**
 * `quiet_time.changed` (UL-358): a person set or cleared "do not disturb", or changed the working hours
 * or the time zone. The id only: the settings are read again when it is handled.
 */
export const QuietTimeChangedPayloadSchema = z.object({ userId: z.uuid() });

export type QuietTimeChangedPayload = z.infer<typeof QuietTimeChangedPayloadSchema>;

/**
 * `two_factor.recovery_completed` (UL-486): everything the completion letter needs, written in
 * the transaction that disabled 2FA. The recovery row is already final when the job runs, so the
 * letter is a pure notification; the idempotency key deduplicates a retried send.
 */
export const TwoFactorRecoveryCompletedPayloadSchema = z.object({
  recoveryId: z.uuid(),
  email: z.string().min(3).max(320),
  locale: z.string().min(2).nullable(),
  executeAt: z.iso.datetime(),
});

export type TwoFactorRecoveryCompletedPayload = z.infer<
  typeof TwoFactorRecoveryCompletedPayloadSchema
>;

/**
 * `two_factor.recovery_disconnect_sessions` (UL-486): the session IDs revoked when recovery
 * completed, written in the same transaction so every api replica still drops their sockets even
 * if Redis was down or the worker restarted before publishing the relay disconnect.
 */
export const TwoFactorRecoveryDisconnectSessionsPayloadSchema = z.object({
  sessionIds: z.array(z.uuid()).min(1),
});

export type TwoFactorRecoveryDisconnectSessionsPayload = z.infer<
  typeof TwoFactorRecoveryDisconnectSessionsPayloadSchema
>;

function route<Schema extends z.ZodType>(r: OutboxRoute<Schema>): OutboxRoute<Schema> {
  return r;
}

/**
 * A task notification (UL-345) is tried again after a database hiccup, like `mention.created`; the
 * unique `(user_id, dedupe_key)` makes a retry write nothing twice.
 */
const TASK_NOTIFICATION_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5_000 },
} satisfies OutboxRoute['options'];

/** Job name and BullMQ retry options of voice access revocations (UL-767, ADR-0010). */
export const VOICE_REVOKE_JOB = 'revoke';
export const VOICE_ACCESS_REVOKE_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 2_000 },
} satisfies OutboxRoute['options'];

/**
 * `AI_WINDOW_STEP` of modules/ai, which core does not import (channel-windows.spec.ts compares them):
 * all messages of a block of this many `seq` are in the same one or two index windows.
 */
export const AI_INDEX_BLOCK = 10n;

/** The replies of one block of a thread in the AI search index (UL-390). */
export const AI_THREAD_BLOCK = 20n;

/**
 * The first blocks of a thread, 200 replies, also hold its root and are built by one job. The later
 * ones do not, so a change of the root never has the whole of a long thread embedded again.
 */
export const AI_THREAD_ROOT_BLOCKS = 10n;

/** A change of a message is indexed half a minute later, and tried for about an hour (UL-388). */
const AI_INDEX_CHANGE_OPTIONS = {
  priority: 10,
  delay: 30_000,
  attempts: 8,
  backoff: { type: 'exponential', delay: 30_000 },
} satisfies OutboxRoute['options'];

/** A number of a message in its channel or thread: a bigint, so a string on the way. */
const messageNumber = z.string().regex(/^[1-9]\d{0,18}$/);

/** The first number of the group of `size` that holds `seq`: 1, size + 1, 2 * size + 1… */
const groupStart = (seq: string, size: bigint) => ((BigInt(seq) - 1n) / size) * size + 1n;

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
    options: TASK_NOTIFICATION_OPTIONS,
  }),
  /** A task became blocked (UL-305), written in the transaction of the change. */
  'task.blocked': route({
    queue: QUEUES.taskBlocked,
    job: 'blocked',
    payload: TaskBlockedPayloadSchema,
    options: TASK_NOTIFICATION_OPTIONS,
  }),
  /** A task is due within 24 hours (UL-309), written with its `task_due_reminders` row. */
  'task.due_soon': route({
    queue: QUEUES.taskDueSoon,
    job: 'due-soon',
    payload: TaskDueSoonPayloadSchema,
    options: TASK_NOTIFICATION_OPTIONS,
  }),
  /**
   * A message mentioned people (UL-341): their notifications. Retried with backoff for a database
   * hiccup; the unique `(user_id, dedupe_key)` makes a retry write nothing twice.
   */
  'mention.created': route({
    queue: QUEUES.notifyMention,
    job: 'mention',
    payload: MentionCreatedPayloadSchema,
    options: { attempts: 3, backoff: { type: 'exponential', delay: 5_000 } },
  }),
  /**
   * A thread reply (UL-347): opens the digest window of its thread, or joins the open one. Retried
   * over some 10 minutes; adding the delayed job twice is a no-op inside the window.
   */
  'thread.reply.created': route({
    queue: QUEUES.notifyDigest,
    job: 'reply',
    payload: ThreadReplyCreatedPayloadSchema,
    options: { attempts: 8, backoff: { type: 'exponential', delay: 5_000 } },
  }),
  /**
   * A notification was written (UL-356), in the transaction of its row. Safe to repeat: the
   * `notification_deliveries` row decides. A queue of its own, which a worker of the previous version
   * does not read; that version leaves the event waiting.
   */
  'notification.created': route({
    queue: QUEUES.notifyDeliver,
    job: 'created',
    payload: NotificationCreatedPayloadSchema,
    options: { attempts: 5, backoff: { type: 'exponential', delay: 5_000 } },
  }),
  /**
   * Quiet time changed (UL-358), in the transaction of the setting: what waits for its end moves to the
   * new one. Every change has a job of its own, never shared: one made while an earlier job runs would
   * be missed. Safe to repeat, and repeated for 40 minutes: nothing else notices a job that sleeps on.
   */
  'quiet_time.changed': route({
    queue: QUEUES.notifyDeliver,
    job: 'reschedule',
    payload: QuietTimeChangedPayloadSchema,
    options: { attempts: 10, backoff: { type: 'exponential', delay: 5_000 } },
  }),
  /**
   * Delayed two-factor recovery finished (UL-486): the owner must hear that the account's second
   * factor is off and every session ended, so the letter is retried like every security notice.
   */
  'two_factor.recovery_completed': route({
    queue: QUEUES.twoFactorRecovery,
    job: 'completed-mail',
    payload: TwoFactorRecoveryCompletedPayloadSchema,
    options: { attempts: 5, backoff: { type: 'exponential', delay: 5_000 } },
  }),
  /**
   * Sessions revoked by completed recovery (UL-486): retried until Redis accepts the disconnect
   * command for each session; the api relay subscriber handles duplicates idempotently.
   */
  'two_factor.recovery_disconnect_sessions': route({
    queue: QUEUES.twoFactorRecovery,
    job: 'disconnect-sessions',
    payload: TwoFactorRecoveryDisconnectSessionsPayloadSchema,
    options: { attempts: 10, backoff: { type: 'exponential', delay: 5_000 } },
  }),
  /**
   * Sessions a platform admin ended (UL-565, a ban or a sign-out everywhere): the same job, so
   * their sockets close even when the api stops right after the commit.
   */
  'user.sessions_revoked': route({
    queue: QUEUES.twoFactorRecovery,
    job: 'disconnect-sessions',
    payload: TwoFactorRecoveryDisconnectSessionsPayloadSchema,
    options: { attempts: 10, backoff: { type: 'exponential', delay: 5_000 } },
  }),
  /**
   * A ban or an unban (UL-565): the letter to the user, retried over some four hours while mail is
   * down. Ids only: the worker reads the address and the reason when it sends. A queue of its own,
   * which a worker of the previous version does not read.
   */
  'user.account_letter': route({
    queue: QUEUES.accountLetter,
    job: 'send',
    payload: z.object({ userId: z.uuid(), auditId: z.uuid() }),
    options: { attempts: 10, backoff: { type: 'exponential', delay: 30_000 } },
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
  /**
   * An operator asked to index a channel and its threads for the AI search (UL-387, UL-1089). The priority is
   * AI_PRIORITY.BULK of modules/ai: without one the job would overtake every prioritized job.
   */
  'ai.index.channel': route({
    queue: QUEUES.aiIndex,
    job: 'reindex-channel',
    payload: z.object({ channelId: z.uuid() }),
    options: { priority: 20, attempts: 5, backoff: { type: 'exponential', delay: 5_000 } },
  }),
  /**
   * An operator asked to index the tasks, decisions and standup answers of a project (UL-1093). The
   * priority is that of `ai.index.channel`. More attempts than there: one call per source, so a large
   * project meets more of the provider's passing errors, and the job goes on where it was.
   */
  'ai.index.project': route({
    queue: QUEUES.aiIndex,
    job: 'reindex-project',
    payload: z.object({ projectId: z.uuid() }),
    options: { priority: 20, attempts: 10, backoff: { type: 'exponential', delay: 5_000 } },
  }),
  /**
   * A message of a public or private channel was sent (UL-388), edited or deleted (UL-389): the
   * worker builds the index windows around its `seq` again. Written by the api, which does not know
   * if indexing is on: without a provider the job ends at once. The priority is
   * AI_PRIORITY.BACKGROUND.
   *
   * One job per block, 30 s after its first change. A change while that job waits adds nothing: the
   * job reads the texts when it runs. A change while it runs gives one more job after it
   * (`keepLastIfActive`). No `ttl`: it would drop a change made after the job. No `replace`: every
   * message of a busy channel would push the job back. Retried for about an hour, because the
   * changes made meanwhile hang on this job.
   */
  'ai.index.windows': route({
    queue: QUEUES.aiIndex,
    job: 'reindex-windows',
    payload: z.object({ channelId: z.uuid(), seq: messageNumber }),
    options: AI_INDEX_CHANGE_OPTIONS,
    deduplication: ({ channelId, seq }) => ({
      id: `ai-windows:${channelId}:${String(groupStart(seq, AI_INDEX_BLOCK))}`,
      keepLastIfActive: true,
    }),
  }),
  /**
   * A reply in a thread of a public or private channel was sent, edited or deleted, or the root of a
   * thread was changed (UL-390): the worker builds the blocks of the thread around `threadSeq` again.
   * For the root that is 1. Everything said of `ai.index.windows` holds here: one job for all changes
   * that need the same blocks, `threadBlocks` of modules/ai.
   */
  'ai.index.thread': route({
    queue: QUEUES.aiIndex,
    job: 'reindex-thread',
    payload: z.object({ channelId: z.uuid(), rootId: z.uuid(), threadSeq: messageNumber }),
    options: AI_INDEX_CHANGE_OPTIONS,
    deduplication: ({ rootId, threadSeq }) => {
      const block = groupStart(threadSeq, AI_THREAD_BLOCK);
      const start = block > AI_THREAD_BLOCK * AI_THREAD_ROOT_BLOCKS ? block : 1n;
      return { id: `ai-thread:${rootId}:${String(start)}`, keepLastIfActive: true };
    },
  }),
  /**
   * A task was created, or its title, description, blocked reason or column changed (UL-391): the
   * worker builds its chunk again. A move inside a column, the assignee, the priority and the deadline
   * are not in the chunk and write nothing. One job per task, with the rules of `ai.index.windows`.
   */
  'ai.index.task': route({
    queue: QUEUES.aiIndex,
    job: 'reindex-task',
    payload: z.object({ taskId: z.uuid() }),
    options: AI_INDEX_CHANGE_OPTIONS,
    deduplication: ({ taskId }) => ({ id: `ai-task:${taskId}`, keepLastIfActive: true }),
  }),
  /**
   * A decision was saved, or replaced by another (UL-392): the worker builds its chunk again. For a
   * replacement both rows are written, as the status of the old one is in its chunk. One job per
   * decision, with the rules of `ai.index.windows`.
   */
  'ai.index.decision': route({
    queue: QUEUES.aiIndex,
    job: 'reindex-decision',
    payload: z.object({ decisionId: z.uuid() }),
    options: AI_INDEX_CHANGE_OPTIONS,
    deduplication: ({ decisionId }) => ({
      id: `ai-decision:${decisionId}`,
      keepLastIfActive: true,
    }),
  }),
  /**
   * A standup answer was sent or sent again, or its reply was edited in the thread (UL-392): the
   * worker builds its chunk again. It names the reply, which the answer is read by. A deleted reply
   * writes nothing: its chunk leaves in the transaction of the deletion. One job per reply, with the
   * rules of `ai.index.windows`.
   */
  'ai.index.standup_answer': route({
    queue: QUEUES.aiIndex,
    job: 'reindex-standup-answer',
    payload: z.object({ messageId: z.uuid() }),
    options: AI_INDEX_CHANGE_OPTIONS,
    deduplication: ({ messageId }) => ({ id: `ai-standup:${messageId}`, keepLastIfActive: true }),
  }),
  /**
   * Voice access ended (UL-767): recorded in the membership removal's transaction. `processedAt`
   * on outbox only means enqueued; `voice_access_revocations.completed_at` is set by the worker only
   * after LiveKit confirms (or answers 404 not_found), and recovery re-queues unfinished rows.
   * `once`: one more look at a revocation that has a job of its own, which may be postponed (UL-1098).
   */
  'voice.access_revoke_requested': route({
    queue: QUEUES.voiceAccess,
    job: VOICE_REVOKE_JOB,
    payload: z.object({ revocationId: z.uuid(), once: z.literal(true).optional() }),
    options: VOICE_ACCESS_REVOKE_OPTIONS,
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

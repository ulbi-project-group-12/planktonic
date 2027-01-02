import { z } from 'zod';
import { ProjectKeyParamsSchema } from './project.js';
import { TaskKeySchema, TaskMentionSchema } from './task.js';

export const DECISION_TITLE_MAX_LENGTH = 120;
export const DECISION_BODY_MAX_LENGTH = 4_000;
export const DECISION_SUPERSEDE_REASON_MAX_LENGTH = 1_000;
/** How many tasks one decision may be linked to (UL-380): the list is sent with the decision. */
export const DECISION_TASKS_MAX = 50;

const NUL = '\u0000';

/** What was decided, in one line: trimmed, non-empty, limited length, no NUL. */
export const DecisionTitleSchema = z
  .string()
  .trim()
  .min(1)
  .max(DECISION_TITLE_MAX_LENGTH)
  .refine((title) => !title.includes(NUL), {
    error: 'Title must not contain a null character',
    params: { code: 'validation.null_character' },
  });

/**
 * Context and reasons of the decision. Required: the record has to make sense on its own once
 * the discussion it came from is deleted or forgotten, so a bare link is not a decision.
 */
export const DecisionBodySchema = z
  .string()
  .trim()
  .min(1)
  .max(DECISION_BODY_MAX_LENGTH)
  .refine((body) => !body.includes(NUL), {
    error: 'Description must not contain a null character',
    params: { code: 'validation.null_character' },
  });

/** Why a decision replaces an earlier one (UL-379): required, so the history explains itself. */
export const DecisionSupersedeReasonSchema = z
  .string()
  .trim()
  .min(1)
  .max(DECISION_SUPERSEDE_REASON_MAX_LENGTH)
  .refine((reason) => !reason.includes(NUL), {
    error: 'Reason must not contain a null character',
    params: { code: 'validation.null_character' },
  });

/**
 * The ADR lifecycle (UL-377). A saved decision starts ACCEPTED; SUPERSEDED arrives with the
 * replacement flow (UL-379), PROPOSED with drafts (UL-411). The log is append-only: a decision
 * never goes back to an earlier status and is never hard-deleted.
 */
export const DecisionStatusSchema = z.enum(['PROPOSED', 'ACCEPTED', 'SUPERSEDED', 'DEPRECATED']);

export type DecisionStatus = z.infer<typeof DecisionStatusSchema>;

/**
 * Body of `POST /workspaces/:slug/projects/:key/decisions`. A decision is saved from exactly one of
 * a message (`sourceMessageId`) and a whole thread (`sourceThreadRootId`, the message the replies
 * hang on, UL-378); the other one is left out or `null`. The source must live in a channel of this
 * very project and be readable by the author: a DM or another project's channel belongs to nobody
 * the decision tab shows it to.
 *
 * `clientRequestId` makes the call idempotent (UL-1037): a repeat with the same id and content
 * returns the decision stored by the first call, and the same id with other content is refused
 * (`409 decision.client_request_id_reused`). Without it, or with `null`, which generated clients may
 * send for an unset field, every call saves a new decision.
 */
export const CreateDecisionRequestSchema = z
  .object({
    title: DecisionTitleSchema,
    body: DecisionBodySchema,
    sourceMessageId: z.uuidv7().nullish(),
    sourceThreadRootId: z.uuidv7().nullish(),
    clientRequestId: z.uuid().nullish(),
  })
  .refine((body) => (body.sourceMessageId == null) !== (body.sourceThreadRootId == null), {
    message: 'exactly one of sourceMessageId and sourceThreadRootId',
  });

export type CreateDecisionRequest = z.infer<typeof CreateDecisionRequestSchema>;

/**
 * Body of `POST /workspaces/:slug/projects/:key/decisions/:decisionId/supersede` (UL-379): the
 * new decision and why it replaces the one in the path.
 */
export const SupersedeDecisionRequestSchema = z.object({
  title: DecisionTitleSchema,
  body: DecisionBodySchema,
  reason: DecisionSupersedeReasonSchema,
});

export type SupersedeDecisionRequest = z.infer<typeof SupersedeDecisionRequestSchema>;

/** A neighbour in a chain of replacements: enough to name it and link to it. */
export const DecisionLinkSchema = z.object({ id: z.uuidv7(), title: z.string() });

export type DecisionLink = z.infer<typeof DecisionLinkSchema>;

/**
 * The discussion a decision was saved from, as the requesting user may follow it. It carries no
 * text: the decision's own title and body are the record. `deleted` marks a soft-deleted
 * message (the link then lands on a tombstone); `channelReadable` tells whether the link leads
 * anywhere for this reader — a project member outside a private channel sees the decision but
 * not the discussion. For them both ids are `null` and `deleted` is `false`, whatever became of
 * the message: a channel they may not know about is not named (UL-873).
 */
export const DecisionSourceMessageSchema = z.object({
  /** `null` exactly when `channelReadable` is false. */
  messageId: z.uuidv7().nullable(),
  /** `null` exactly when `channelReadable` is false. */
  channelId: z.uuidv7().nullable(),
  deleted: z.boolean(),
  channelReadable: z.boolean(),
});

export type DecisionSourceMessage = z.infer<typeof DecisionSourceMessageSchema>;

/**
 * The whole thread a decision was saved from (UL-378), by the rules of `DecisionSourceMessageSchema`.
 * `deleted`: its first message was deleted; the replies, if any, can still be read.
 */
export const DecisionSourceThreadSchema = z.object({
  /** `null` exactly when `channelReadable` is false. */
  rootId: z.uuidv7().nullable(),
  /** `null` exactly when `channelReadable` is false. */
  channelId: z.uuidv7().nullable(),
  deleted: z.boolean(),
  channelReadable: z.boolean(),
});

export type DecisionSourceThread = z.infer<typeof DecisionSourceThreadSchema>;

export const DecisionResponseSchema = z.object({
  id: z.uuidv7(),
  projectKey: z.string(),
  title: z.string(),
  body: z.string(),
  status: DecisionStatusSchema,
  author: z.object({ id: z.uuid(), name: z.string() }),
  createdAt: z.iso.datetime(),
  /** `null` for a decision that was not saved from a single message. */
  sourceMessage: DecisionSourceMessageSchema.nullable(),
  /** `null` for a decision that was not saved from a thread. Never set together with `sourceMessage`. */
  sourceThread: DecisionSourceThreadSchema.nullable(),
  /** The decision this one replaced, or `null` (UL-379). */
  supersedes: DecisionLinkSchema.nullable(),
  /** Why this decision replaced `supersedes`; `null` exactly when that is. */
  supersedeReason: z.string().nullable(),
  /** The decision that replaced this one, or `null` while it is current. */
  supersededBy: DecisionLinkSchema.nullable(),
  /**
   * The linked tasks of the project (UL-380), in the order they were linked. Empty for a reader
   * without the right to read tasks.
   */
  tasks: z.array(TaskMentionSchema),
});

export type DecisionResponse = z.infer<typeof DecisionResponseSchema>;

/** The decisions of a project, newest first. */
export const ListDecisionsResponseSchema = z.array(DecisionResponseSchema);

export type ListDecisionsResponse = z.infer<typeof ListDecisionsResponseSchema>;

/** Path params of `/workspaces/:slug/projects/:key/decisions/:decisionId` and its actions. */
export const DecisionIdParamsSchema = ProjectKeyParamsSchema.extend({ decisionId: z.uuid() });

export type DecisionIdParams = z.infer<typeof DecisionIdParamsSchema>;

/** Path params of `.../decisions/:decisionId/tasks/:taskKey` (UL-380): link and unlink. */
export const DecisionTaskParamsSchema = DecisionIdParamsSchema.extend({ taskKey: TaskKeySchema });

export type DecisionTaskParams = z.infer<typeof DecisionTaskParamsSchema>;

/** What the task card shows of a decision linked to its task (UL-380). */
export const TaskDecisionSchema = DecisionLinkSchema.extend({ status: DecisionStatusSchema });

export type TaskDecision = z.infer<typeof TaskDecisionSchema>;

/** The decisions linked to one task, newest first. */
export const ListTaskDecisionsResponseSchema = z.array(TaskDecisionSchema);

export type ListTaskDecisionsResponse = z.infer<typeof ListTaskDecisionsResponseSchema>;

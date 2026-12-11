import { z } from 'zod';
import { ProjectKeyParamsSchema } from './project.js';

export const DECISION_TITLE_MAX_LENGTH = 120;
export const DECISION_BODY_MAX_LENGTH = 4_000;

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

/**
 * The ADR lifecycle (UL-377). A saved decision starts ACCEPTED; SUPERSEDED arrives with the
 * replacement flow (UL-379), PROPOSED with drafts (UL-411). The log is append-only: a decision
 * never goes back to an earlier status and is never hard-deleted.
 */
export const DecisionStatusSchema = z.enum(['PROPOSED', 'ACCEPTED', 'SUPERSEDED', 'DEPRECATED']);

export type DecisionStatus = z.infer<typeof DecisionStatusSchema>;

/**
 * Body of `POST /workspaces/:slug/projects/:key/decisions`. The source message must live in a
 * channel of this very project and be readable by the author: a DM or another project's
 * channel belongs to nobody the decision tab shows it to.
 */
export const CreateDecisionRequestSchema = z.object({
  title: DecisionTitleSchema,
  body: DecisionBodySchema,
  sourceMessageId: z.uuidv7(),
});

export type CreateDecisionRequest = z.infer<typeof CreateDecisionRequestSchema>;

/**
 * The discussion a decision was saved from, as the requesting user may follow it. It carries no
 * text: the decision's own title and body are the record. `deleted` marks a soft-deleted
 * message (the link then lands on a tombstone); `channelReadable` tells whether the link leads
 * anywhere for this reader — a project member outside a private channel sees the decision but
 * not the discussion.
 */
export const DecisionSourceMessageSchema = z.object({
  messageId: z.uuidv7(),
  channelId: z.uuidv7(),
  deleted: z.boolean(),
  channelReadable: z.boolean(),
});

export type DecisionSourceMessage = z.infer<typeof DecisionSourceMessageSchema>;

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
});

export type DecisionResponse = z.infer<typeof DecisionResponseSchema>;

/** The decisions of a project, newest first. */
export const ListDecisionsResponseSchema = z.array(DecisionResponseSchema);

export type ListDecisionsResponse = z.infer<typeof ListDecisionsResponseSchema>;

/** Path params of `GET /workspaces/:slug/projects/:key/decisions/:decisionId`. */
export const DecisionIdParamsSchema = ProjectKeyParamsSchema.extend({ decisionId: z.uuid() });

export type DecisionIdParams = z.infer<typeof DecisionIdParamsSchema>;

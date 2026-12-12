import { z } from 'zod';

/** Longest text of one checklist item (UL-281). */
export const CHECKLIST_ITEM_TEXT_MAX_LENGTH = 300;

/** Most items one task's checklist may hold: the card renders the whole list at once. */
export const CHECKLIST_MAX_ITEMS = 100;

const NUL = '\u0000';

/** Checklist item text: trimmed, non-empty, limited length, no NUL. */
export const ChecklistItemTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(CHECKLIST_ITEM_TEXT_MAX_LENGTH)
  .refine((text) => !text.includes(NUL), {
    error: 'Text must not contain a null character',
    params: { code: 'validation.null_character' },
  });

/**
 * One checklist item of a task (UL-281). `position` is a fractional-indexing key compared
 * byte-wise (`COLLATE "C"`, ADR-0003): the task answer already lists the items in that order, so a
 * client never sorts them itself; the key is exposed for the reordering slice that comes later.
 */
export const ChecklistItemSchema = z.object({
  id: z.uuidv7(),
  text: z.string(),
  done: z.boolean(),
  position: z.string().min(1),
});

export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;

/** Body of `POST /workspaces/:slug/projects/:key/tasks/:taskKey/checklist`: appends one item. */
export const CreateChecklistItemRequestSchema = z.strictObject({
  text: ChecklistItemTextSchema,
});

export type CreateChecklistItemRequest = z.infer<typeof CreateChecklistItemRequestSchema>;

/**
 * Body of `PATCH /workspaces/:slug/projects/:key/tasks/:taskKey/checklist/:itemId`: sets the
 * mark to the given value, so a repeated request after a lost answer is harmless.
 */
export const UpdateChecklistItemRequestSchema = z.strictObject({
  done: z.boolean(),
});

export type UpdateChecklistItemRequest = z.infer<typeof UpdateChecklistItemRequestSchema>;

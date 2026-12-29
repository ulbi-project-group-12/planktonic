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

/**
 * Body of `POST /workspaces/:slug/projects/:key/tasks/:taskKey/checklist`: appends one item.
 *
 * `clientRequestId` makes the call idempotent (UL-592): a repeat with the same id and text returns
 * the item made by the first call, as it is now, and the same id with another text is refused
 * (`409 task.checklist_client_request_id_reused`). The id counts within the task. Without it, or
 * with `null`, which generated clients may send for an unset field, every call adds a new item.
 */
export const CreateChecklistItemRequestSchema = z.strictObject({
  text: ChecklistItemTextSchema,
  clientRequestId: z.uuid().nullish(),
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

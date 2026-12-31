import { z } from 'zod';
import { AdminSearchTextSchema, integerText } from './admin-overview.js';
import { AdminUserActionRequestSchema } from './admin-users.js';

/**
 * The platform admin's workspaces list and card (UL-564). Counts only: no message text and no
 * name of a channel or a project of a workspace (ADR-0007 §8).
 */

const count = z.number().int().nonnegative();

export const ADMIN_WORKSPACES_PAGE_LIMIT = 100;
export const ADMIN_WORKSPACES_DEFAULT_PAGE_SIZE = 50;
/** Room for the longest workspace name in any script, encoded. */
export const ADMIN_WORKSPACES_CURSOR_MAX_LENGTH = 2048;

export const AdminWorkspaceSort = z.enum(['newest', 'name', 'members', 'storage']);

export type AdminWorkspaceSort = z.infer<typeof AdminWorkspaceSort>;

/**
 * A bound of the creation period, at most to the millisecond: that is what `created_at` holds, and
 * finer digits would be dropped on the way to the database.
 */
const createdBound = z.iso
  .datetime({ offset: true })
  .refine((value) => !/\.\d{4}/.test(value), 'At most three digits of a second')
  .meta({ description: 'ISO 8601 with an offset; at most three digits of a second.' });

/**
 * Query of `GET /api/admin/workspaces`. Every field arrives as a string; unknown keys are dropped.
 *
 * - `q`: part of the name or the slug, any case; `%` and `_` are ordinary characters.
 * - `createdFrom` (inclusive) and `createdTo` (exclusive): when it was created.
 * - `sort`: `newest`, `name`, `members` (most first) or `storage` (most bytes first).
 * - `cursor`: the `nextCursor` of the previous page, with the same `sort` and filters. Opaque: it
 *   holds the sort value and the id of the last row shown, as they were then, so a later change
 *   of that workspace moves no other one between pages. A workspace that itself changes its place
 *   meanwhile can show twice or not at all.
 *
 * Every answered page is journaled (`admin.workspace.list`): the ids shown, never the search text.
 */
export const AdminWorkspacesQuerySchema = z
  .object({
    q: AdminSearchTextSchema.optional(),
    createdFrom: createdBound.optional(),
    createdTo: createdBound.optional(),
    sort: AdminWorkspaceSort.default('newest'),
    cursor: z
      .string()
      .max(ADMIN_WORKSPACES_CURSOR_MAX_LENGTH)
      .regex(/^[A-Za-z0-9_-]+$/, 'cursor must be a nextCursor returned by a previous page')
      .optional(),
    limit: integerText(ADMIN_WORKSPACES_PAGE_LIMIT)
      .pipe(z.number().min(1).max(ADMIN_WORKSPACES_PAGE_LIMIT))
      .default(ADMIN_WORKSPACES_DEFAULT_PAGE_SIZE),
  })
  .refine(
    ({ createdFrom, createdTo }) =>
      createdFrom === undefined ||
      createdTo === undefined ||
      new Date(createdFrom).getTime() < new Date(createdTo).getTime(),
    { message: 'createdFrom must be earlier than createdTo', path: ['createdTo'] },
  );

/** The query as the client writes it (strings), before parsing. */
export type AdminWorkspacesQueryInput = z.input<typeof AdminWorkspacesQuerySchema>;
/** The parsed query, defaults applied. */
export type AdminWorkspacesQuery = z.output<typeof AdminWorkspacesQuerySchema>;

/** One row of the workspaces list. */
export const AdminWorkspaceSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  slug: z.string(),
  createdAt: z.iso.datetime(),
  state: z.enum(['active', 'suspended']).meta({
    description: 'Every workspace is `active` until workspaces can be suspended (UL-567).',
  }),
  memberCount: count.meta({
    description:
      "Every member, deactivated accounts included: the workspace's own member list hides them.",
  }),
  projectCount: count.meta({ description: 'Every project, private ones included.' }),
  fileBytes: z.string().regex(/^\d+$/).meta({
    description: 'Total size of uploaded files, bytes; a string because it can pass 2^53.',
  }),
});

export type AdminWorkspace = z.infer<typeof AdminWorkspaceSchema>;

export const AdminWorkspacesResponseSchema = z.object({
  items: z.array(AdminWorkspaceSchema),
  nextCursor: z.string().nullable().meta({
    description: 'Pass as `cursor` for the next page; null on the last page.',
  }),
});

export type AdminWorkspacesResponse = z.infer<typeof AdminWorkspacesResponseSchema>;

export const AdminWorkspaceParamsSchema = z.object({ workspaceId: z.uuid() });

export type AdminWorkspaceParams = z.infer<typeof AdminWorkspaceParamsSchema>;

/** `GET /api/admin/workspaces/:workspaceId`. Reading it is journaled (`admin.workspace.view`). */
export const AdminWorkspaceDetailsResponseSchema = AdminWorkspaceSchema.extend({
  owners: z
    .array(
      z.object({
        id: z.uuid(),
        name: z.string(),
        email: z.string(),
        deactivatedAt: z.iso.datetime().nullable(),
      }),
    )
    .meta({ description: 'Members with the owner role, oldest account first, at most 100.' }),
});

export type AdminWorkspaceDetailsResponse = z.infer<typeof AdminWorkspaceDetailsResponseSchema>;

/**
 * Body of `POST /api/admin/workspaces/:workspaceId/ownership` (UL-1097): who becomes the owner in
 * place of one whose account is blocked, and why. The reason goes to the audit journal.
 */
export const AdminTransferWorkspaceRequestSchema = z.object({
  userId: z.uuid().meta({ description: 'An active member of the workspace.' }),
  reason: AdminUserActionRequestSchema.shape.reason.meta({
    description: 'Why; required, kept in the journal.',
  }),
});

export type AdminTransferWorkspaceRequest = z.infer<typeof AdminTransferWorkspaceRequestSchema>;

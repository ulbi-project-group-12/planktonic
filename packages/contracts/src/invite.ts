import { z } from 'zod';
import { HttpErrorResponse } from './errors.js';
import { WorkspaceRoleSchema, WorkspaceSlug } from './workspace.js';

export const InviteRoleSchema = WorkspaceRoleSchema.exclude(['OWNER']);

export type InviteRole = z.infer<typeof InviteRoleSchema>;

const InviteTokenSchema = z.string().min(1);

/**
 * The body of `POST /api/invites/preview` and `POST /api/invites/accept` (UL-477). The token is
 * the whole right to join a workspace, so it travels only in a request body: a path or query
 * reaches the access logs of every proxy in front of the api.
 */
export const InviteTokenRequestSchema = z.object({ token: InviteTokenSchema });

export type InviteTokenRequest = z.infer<typeof InviteTokenRequestSchema>;

export const InviteIdParamsSchema = z.object({ inviteId: z.uuidv7() });

export type InviteIdParams = z.infer<typeof InviteIdParamsSchema>;

export const CreateInviteRequestSchema = z.object({ role: InviteRoleSchema });

export type CreateInviteRequest = z.infer<typeof CreateInviteRequestSchema>;

export const CreateInviteResponseSchema = CreateInviteRequestSchema.extend({
  token: InviteTokenSchema,
});

export type CreateInviteResponse = z.infer<typeof CreateInviteResponseSchema>;

export const GetInviteResponseSchema = z.object({
  workspaceName: z.string(),
  workspaceSlug: WorkspaceSlug,
  role: InviteRoleSchema,
});

export type GetInviteResponse = z.infer<typeof GetInviteResponseSchema>;

export const AcceptInviteResponseSchema = GetInviteResponseSchema.pick({ workspaceSlug: true });

export type AcceptInviteResponse = z.infer<typeof AcceptInviteResponseSchema>;

export const AcceptInviteOutcomeSchema = AcceptInviteResponseSchema.extend({
  outcome: z.enum(['joined', 'already_member']),
});

export type AcceptInviteOutcome = z.infer<typeof AcceptInviteOutcomeSchema>;

export const InviteListItemSchema = z.object({
  id: z.uuidv7(),
  role: InviteRoleSchema,
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  createdBy: z.object({
    id: z.uuid(),
    name: z.string(),
  }),
});

export type InviteListItem = z.infer<typeof InviteListItemSchema>;

export const ListInvitesResponseSchema = z.array(InviteListItemSchema);

export type ListInvitesResponse = z.infer<typeof ListInvitesResponseSchema>;

export const InviteNotFoundResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(404),
  code: z.literal('invite.not_found'),
});

export type InviteNotFoundResponse = z.infer<typeof InviteNotFoundResponseSchema>;

export const InviteGoneResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(410),
  code: z.enum(['invite.expired', 'invite.consumed', 'invite.revoked']),
});

export type InviteGoneResponse = z.infer<typeof InviteGoneResponseSchema>;

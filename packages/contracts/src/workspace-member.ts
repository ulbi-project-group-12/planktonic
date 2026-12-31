import { z } from 'zod';
import { WorkspaceRoleSchema, WorkspaceSlugParamsSchema } from './workspace.js';

export const WorkspaceMemberSchema = z.object({
  userId: z.uuid(),
  name: z.string(),
  role: WorkspaceRoleSchema,
});

export type WorkspaceMember = z.infer<typeof WorkspaceMemberSchema>;

/**
 * Query of the member lists of a workspace, a project and a channel (UL-1106). The lists hide
 * members whose account is blocked. With `includeBlocked=true` whoever may remove such a member
 * gets them too, marked `blocked`; anybody else gets the same answer as without the parameter.
 * One exception: in the workspace list an admin also gets a blocked owner, whom they cannot remove.
 */
export const MemberListQuerySchema = z.object({
  includeBlocked: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});

export type MemberListQuery = z.infer<typeof MemberListQuerySchema>;

/** Present only on a member whose account is blocked, and only when the caller asked for them. */
export const BlockedMemberMarkSchema = z.literal(true).optional();

export const ListWorkspaceMembersResponseSchema = z.array(
  WorkspaceMemberSchema.extend({ blocked: BlockedMemberMarkSchema }),
);

export type ListWorkspaceMembersResponse = z.infer<typeof ListWorkspaceMembersResponseSchema>;

export const WorkspaceMemberParamsSchema = WorkspaceSlugParamsSchema.extend({
  userId: WorkspaceMemberSchema.shape.userId,
});

export type WorkspaceMemberParams = z.infer<typeof WorkspaceMemberParamsSchema>;

export const ChangeWorkspaceMemberRoleRequestSchema = z.object({
  role: WorkspaceRoleSchema.exclude(['OWNER']),
});

export type ChangeWorkspaceMemberRoleRequest = z.infer<
  typeof ChangeWorkspaceMemberRoleRequestSchema
>;

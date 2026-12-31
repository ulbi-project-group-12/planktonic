import type { Prisma, ProjectRole, WsRole } from '../../generated/prisma/client.js';

export interface ManagerScope {
  workspaceId: string;
  projectId: string;
  userId: string;
}

/** The `project.repo.manage` rule of AccessService, applied to the roles read under the locks. */
export type CanManage = (workspaceRole: WsRole, projectRole: ProjectRole | null) => boolean;

export type ManageRefusal = 'not_found' | 'forbidden';

export interface ManagerRoles {
  workspaceRole: WsRole;
  projectRole: ProjectRole | null;
}

/**
 * The second access check of a write to a project's GitHub connection: the roles re-read under
 * share locks, in the order member removal takes them, so a demotion that commits first is seen
 * and a later one waits. The account's own row goes first: a deactivation takes it too (UL-565).
 * These are the first locks of every such transaction.
 */
export async function lockManager(
  tx: Prisma.TransactionClient,
  { workspaceId, projectId, userId }: ManagerScope,
  canManage: CanManage,
): Promise<ManagerRoles | ManageRefusal> {
  await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${userId}::uuid FOR SHARE`;
  const [workspaceMember] = await tx.$queryRaw<{ role: WsRole }[]>`
    SELECT wm.role FROM workspace_members wm
    JOIN users u ON u.id = wm.user_id
    WHERE wm.workspace_id = ${workspaceId}::uuid AND wm.user_id = ${userId}::uuid
      AND u.deactivated_at IS NULL
    FOR SHARE OF wm
  `;
  if (!workspaceMember) return 'not_found';
  const [projectMember] = await tx.$queryRaw<{ role: ProjectRole }[]>`
    SELECT role FROM project_members
    WHERE project_id = ${projectId}::uuid AND user_id = ${userId}::uuid
    FOR SHARE
  `;
  const projectRole = projectMember?.role ?? null;
  if (!canManage(workspaceMember.role, projectRole)) {
    return projectRole ? 'forbidden' : 'not_found';
  }
  return { workspaceRole: workspaceMember.role, projectRole };
}

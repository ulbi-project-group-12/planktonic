import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import type { ProjectRole, WsRole } from '../../../generated/prisma/client.js';
import type { UserInstallation } from './github-user.client.js';

@Injectable()
export class GithubConnectRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findProject(slug: string, key: string) {
    const project = await this.prisma.project.findFirst({
      where: { key, workspace: { slug } },
      select: { id: true, workspaceId: true },
    });
    return project && { projectId: project.id, workspaceId: project.workspaceId };
  }

  /**
   * Saves all of them or none, if the person still manages the project: the roles are re-read
   * under row locks, in the order member removal takes them. GitHub has just listed the
   * installations as active, so a stored suspension is over. `null` means saved.
   */
  saveInstallations(
    { workspaceId, projectId, userId }: { workspaceId: string; projectId: string; userId: string },
    installations: readonly UserInstallation[],
    canManage: (workspaceRole: WsRole, projectRole: ProjectRole | null) => boolean,
  ): Promise<'not_found' | 'forbidden' | null> {
    return this.prisma.$transaction(async (tx) => {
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
      // One order for everybody, so two people saving the same installations cannot deadlock.
      for (const installation of [...installations].sort((one, two) => one.id - two.id)) {
        const { id, accountLogin, accountType } = installation;
        const accountId = BigInt(installation.accountId);
        const account = { accountId, accountLogin, accountType, suspendedAt: null };
        await tx.githubInstallation.upsert({
          where: { id: BigInt(id) },
          create: { id: BigInt(id), ...account },
          update: account,
        });
      }
      return null;
    });
  }
}

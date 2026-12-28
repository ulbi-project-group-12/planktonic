import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import {
  type CanManage,
  lockManager,
  type ManageRefusal,
  type ManagerScope,
} from '../project-manager.repository.js';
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
    scope: ManagerScope,
    installations: readonly UserInstallation[],
    canManage: CanManage,
  ): Promise<ManageRefusal | null> {
    return this.prisma.$transaction(async (tx) => {
      const roles = await lockManager(tx, scope, canManage);
      if (typeof roles === 'string') return roles;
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

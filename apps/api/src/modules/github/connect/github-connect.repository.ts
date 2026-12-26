import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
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

  /** GitHub has just listed these as active, so a stored suspension is over. */
  async saveInstallations(installations: readonly UserInstallation[]): Promise<void> {
    for (const { id, accountId, accountLogin, accountType } of installations) {
      const account = {
        accountId: BigInt(accountId),
        accountLogin,
        accountType,
        suspendedAt: null,
      };
      await this.prisma.githubInstallation.upsert({
        where: { id: BigInt(id) },
        create: { id: BigInt(id), ...account },
        update: account,
      });
    }
  }
}

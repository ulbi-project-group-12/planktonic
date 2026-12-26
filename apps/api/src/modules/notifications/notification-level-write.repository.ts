import { Injectable } from '@nestjs/common';
import type { NotificationLevel } from '@app/contracts';
import type { Prisma } from '../../generated/prisma/client.js';
import type { ProjectRole, WsRole } from '../../generated/prisma/enums.js';
import type { MessageSendFacts } from '../../core/access/access.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { MessagesRepository } from '../messages/messages.repository.js';

/** Writes `NotificationPref` of channels (UL-348) and projects (UL-349). */
@Injectable()
export class NotificationLevelWriteRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly messages: MessagesRepository,
  ) {}

  /**
   * Stores the level, or with `null` removes it so that the project's applies again, if `canRead`
   * still allows it on the facts read under row locks, the same locks in the same order as a
   * send: a removal from the channel either commits first and is seen here, or waits for this
   * write. `false` when it does not allow it, and nothing is written. Idempotent; of two parallel
   * writes the last one wins.
   */
  saveChannel(
    userId: string,
    channelId: string,
    level: NotificationLevel | null,
    canRead: (facts: MessageSendFacts) => boolean,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const facts = await this.messages.readSendFacts(tx, channelId, userId);
      if (facts === null || !canRead(facts)) return false;
      await this.write(tx, { userId, scopeType: 'CHANNEL', scopeId: channelId }, level);
      return true;
    });
  }

  /**
   * The same for a project. The roles are locked in the order a removal takes them: the workspace
   * membership, then the project's.
   */
  saveProject(
    userId: string,
    { workspaceId, projectId }: { workspaceId: string; projectId: string },
    level: NotificationLevel | null,
    canRead: (workspaceRole: WsRole | null, projectRole: ProjectRole | null) => boolean,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const workspaceMembers = await tx.$queryRaw<{ role: WsRole }[]>`
        SELECT wm.role FROM workspace_members wm
        JOIN users u ON u.id = wm.user_id
        WHERE wm.workspace_id = ${workspaceId}::uuid AND wm.user_id = ${userId}::uuid
          AND u.deactivated_at IS NULL
        FOR SHARE OF wm, u
      `;
      const projectMembers = await tx.$queryRaw<{ role: ProjectRole }[]>`
        SELECT role FROM project_members
        WHERE project_id = ${projectId}::uuid AND user_id = ${userId}::uuid
        FOR SHARE
      `;
      if (!canRead(workspaceMembers[0]?.role ?? null, projectMembers[0]?.role ?? null)) {
        return false;
      }
      await this.write(tx, { userId, scopeType: 'PROJECT', scopeId: projectId }, level);
      return true;
    });
  }

  private async write(
    client: Prisma.TransactionClient,
    key: Prisma.NotificationPrefUserIdScopeTypeScopeIdCompoundUniqueInput,
    level: NotificationLevel | null,
  ): Promise<void> {
    if (level === null) {
      await client.notificationPref.deleteMany({ where: key });
      return;
    }
    await client.notificationPref.upsert({
      where: { userId_scopeType_scopeId: key },
      create: { ...key, level },
      update: { level },
    });
  }
}

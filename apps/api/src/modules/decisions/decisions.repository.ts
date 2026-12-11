import { Injectable } from '@nestjs/common';
import type { CreateDecisionRequest } from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { DecisionStatus, ProjectRole, WsRole } from '../../generated/prisma/client.js';

export interface DecisionRow {
  id: string;
  title: string;
  body: string;
  status: DecisionStatus;
  createdAt: Date;
  sourceMessageId: string | null;
  project: { key: string };
  author: { id: string; name: string };
}

const decisionInclude = {
  project: { select: { key: true } },
  author: { select: { id: true, name: true } },
} as const;

export type CreateDecisionResult = DecisionRow | 'project_not_found' | 'forbidden' | 'source_gone';

/** Prisma access for project decisions (STACK §3.1). */
@Injectable()
export class DecisionsRepository {
  constructor(private readonly prisma: PrismaService) {}

  findWorkspaceBySlug(slug: string) {
    return this.prisma.workspace.findUnique({ where: { slug }, select: { id: true } });
  }

  findProjectByKey(workspaceId: string, key: string) {
    return this.prisma.project.findUnique({
      where: { workspaceId_key: { workspaceId, key } },
      select: { id: true, key: true },
    });
  }

  /** The project's decision log, newest first; `id` (uuidv7) breaks a tie of one millisecond. */
  listByProject(projectId: string): Promise<DecisionRow[]> {
    return this.prisma.decision.findMany({
      where: { projectId },
      include: decisionInclude,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  }

  /** One decision of the project, or null: an id of another project is not found here. */
  findById(projectId: string, id: string): Promise<DecisionRow | null> {
    return this.prisma.decision.findFirst({ where: { id, projectId }, include: decisionInclude });
  }

  /** The candidate source message with the facts the create gate needs. */
  findMessageForSource(messageId: string) {
    return this.prisma.message.findUnique({
      where: { id: messageId },
      select: {
        id: true,
        channelId: true,
        deletedAt: true,
        channel: { select: { workspaceId: true, projectId: true } },
      },
    });
  }

  /** The source messages of a page of decisions, in one query. */
  findSourceMessages(messageIds: string[]) {
    if (messageIds.length === 0) return Promise.resolve([]);
    return this.prisma.message.findMany({
      where: { id: { in: messageIds } },
      select: { id: true, channelId: true, deletedAt: true },
    });
  }

  /**
   * Saves a decision. The membership facts are re-read under row locks inside the transaction,
   * as for tasks, so a member removed between the access check and the insert cannot write; the
   * source message row is locked too, so a concurrent delete either happens before (the save is
   * refused) or after (the link survives as a tombstone, like any later delete).
   */
  createDecision(
    workspaceId: string,
    projectId: string,
    { title, body, sourceMessageId }: CreateDecisionRequest,
    userId: string,
    canWrite: (workspaceRole: WsRole | null, projectRole: ProjectRole | null) => boolean,
  ): Promise<CreateDecisionResult> {
    return this.prisma.$transaction(async (tx) => {
      const workspaceMembers = await tx.$queryRaw<{ role: WsRole }[]>`
        SELECT role FROM workspace_members
        WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${userId}::uuid
        FOR SHARE
      `;
      const workspaceRole = workspaceMembers[0]?.role;
      if (workspaceRole === undefined) return 'project_not_found';

      const projectMembers = await tx.$queryRaw<{ role: ProjectRole }[]>`
        SELECT pm.role FROM project_members pm
        JOIN users u ON u.id = pm.user_id
        WHERE pm.project_id = ${projectId}::uuid AND pm.user_id = ${userId}::uuid
          AND u.deactivated_at IS NULL
        FOR SHARE OF pm, u
      `;
      if (!canWrite(workspaceRole, projectMembers[0]?.role ?? null)) return 'forbidden';

      const sources = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM messages
        WHERE id = ${sourceMessageId}::uuid AND deleted_at IS NULL
        FOR SHARE
      `;
      if (sources.length === 0) return 'source_gone';

      return tx.decision.create({
        data: { projectId, title, body, authorId: userId, sourceMessageId },
        include: decisionInclude,
      });
    });
  }
}

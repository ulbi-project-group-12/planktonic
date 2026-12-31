import { Injectable } from '@nestjs/common';
import { AccessService } from '../../../core/access/access.service.js';
import { AiSourcesRepository } from '../ai-sources.repository.js';
import type { AiSourceDoc } from './ai-message-sources.js';

/**
 * Decisions as sources for a prompt, by id (UL-392): as `AiTaskSources`, the live rows are read, and
 * access with them, on every call; nothing is kept and no text comes from the index.
 */
@Injectable()
export class AiDecisionSources {
  constructor(
    private readonly repository: AiSourcesRepository,
    private readonly access: AccessService,
  ) {}

  /**
   * In the order of `decisionIds`, without those of a project whose content the reader may not read
   * now: a workspace admin outside the project reads none.
   */
  async read(
    { userId, workspaceId }: { userId: string; workspaceId: string },
    decisionIds: readonly string[],
  ): Promise<AiSourceDoc[]> {
    if (decisionIds.length === 0) return [];
    const projectIds = await this.access.listContentReadableProjectIds({ id: userId }, workspaceId);
    if (projectIds.length === 0) return [];
    const rows = await this.repository.findSourceDecisions(workspaceId, projectIds, decisionIds);
    const byId = new Map(rows.map((row) => [row.id, row]));
    return [...new Set(decisionIds)].flatMap((id): AiSourceDoc[] => {
      const row = byId.get(id);
      if (!row) return [];
      const reason = row.supersedeReason?.trim() ?? '';
      return [
        {
          ref: { type: 'DECISION', id },
          channelId: null,
          projectId: row.projectId,
          data: {
            decision: row.title,
            status: row.status,
            at: row.createdAt.toISOString(),
            text: row.body.trim(),
            ...(reason === '' ? {} : { reason }),
          },
        },
      ];
    });
  }
}

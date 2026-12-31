import { Injectable } from '@nestjs/common';
import { AccessService } from '../../../core/access/access.service.js';
import { AiSourcesRepository } from '../ai-sources.repository.js';
import type { AiSourceDoc } from './ai-message-sources.js';

/**
 * Tasks as sources for a prompt, by id (UL-391): as `AiMessageSources`, the live rows are read, and
 * access with them, on every call; nothing is kept and no text comes from the index.
 */
@Injectable()
export class AiTaskSources {
  constructor(
    private readonly repository: AiSourcesRepository,
    private readonly access: AccessService,
  ) {}

  /**
   * In the order of `taskIds`, without those of a project whose content the reader may not read now:
   * a workspace admin outside the project reads none.
   */
  async read(
    { userId, workspaceId }: { userId: string; workspaceId: string },
    taskIds: readonly string[],
  ): Promise<AiSourceDoc[]> {
    if (taskIds.length === 0) return [];
    const projectIds = await this.access.listContentReadableProjectIds({ id: userId }, workspaceId);
    if (projectIds.length === 0) return [];
    const rows = await this.repository.findSourceTasks(workspaceId, projectIds, taskIds);
    const byId = new Map(rows.map((row) => [row.id, row]));
    return [...new Set(taskIds)].flatMap((id): AiSourceDoc[] => {
      const row = byId.get(id);
      if (!row) return [];
      const blocked = row.blockedReason?.trim() ?? '';
      return [
        {
          ref: { type: 'TASK', id },
          channelId: null,
          projectId: row.projectId,
          data: {
            task: `${row.project.key}-${String(row.number)}`,
            title: row.title,
            status: row.column.name,
            ...(blocked === '' ? {} : { blocked }),
            text: row.description.trim(),
          },
        },
      ];
    });
  }
}

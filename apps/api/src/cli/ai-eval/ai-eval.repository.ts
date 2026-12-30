import { Injectable } from '@nestjs/common';
import { type AuditActor, AuditService } from '../../core/audit/audit.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { EVAL_WORKSPACE_ID } from './ai-eval-ids.js';

@Injectable()
export class AiEvalRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async hasWorkspace(): Promise<boolean> {
    return (await this.prisma.workspace.count({ where: { id: EVAL_WORKSPACE_ID } })) > 0;
  }

  /** The messages of the eval workspace that the index holds under this model. */
  async indexedMessageIds(model: string): Promise<Set<string>> {
    const rows = await this.prisma.aiChunk.findMany({
      where: { workspaceId: EVAL_WORKSPACE_ID, model },
      select: { messageIds: true },
    });
    return new Set(rows.flatMap(({ messageIds }) => messageIds));
  }

  async recordRun(actor: Extract<AuditActor, { kind: 'cli' }>, action: string): Promise<void> {
    await this.prisma.$transaction((tx) =>
      this.audit.record(tx, {
        actor,
        action,
        target: { type: 'workspace', id: EVAL_WORKSPACE_ID },
        reason: null,
      }),
    );
  }
}

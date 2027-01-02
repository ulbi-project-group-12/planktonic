import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { AiModel, Prisma } from '../../generated/prisma/client.js';
import { CATALOG_PROVIDER } from '../ai/catalog/ai-catalog.repository.js';

/** What an admin decides about a model; everything else is the catalog's. */
export type AiModelChange = Partial<
  Pick<AiModel, 'enabled' | 'disabledReason' | 'priority' | 'updatedById'>
>;

/** `ai_models` for the platform admin (UL-951). */
@Injectable()
export class AdminAiModelsRepository {
  constructor(private readonly prisma: PrismaService) {}

  list(): Promise<AiModel[]> {
    return this.prisma.aiModel.findMany({ where: { provider: CATALOG_PROVIDER } });
  }

  find(id: string): Promise<AiModel | null> {
    return this.prisma.aiModel.findFirst({ where: { id, provider: CATALOG_PROVIDER } });
  }

  /**
   * Locks every model and reads them after the wait. The catalog sync locks the same rows in the same
   * order: it and two admins run one after the other, and each sees what the one before it stored.
   */
  async lockAll(tx: Prisma.TransactionClient): Promise<AiModel[]> {
    await tx.$executeRaw`
      SELECT id FROM ai_models WHERE provider = ${CATALOG_PROVIDER} ORDER BY id FOR UPDATE`;
    return tx.aiModel.findMany({ where: { provider: CATALOG_PROVIDER } });
  }

  async update(tx: Prisma.TransactionClient, id: string, change: AiModelChange): Promise<void> {
    await tx.aiModel.update({ where: { id }, data: change, select: { id: true } });
  }
}

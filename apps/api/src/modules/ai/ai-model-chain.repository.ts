import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { CATALOG_PROVIDER } from './catalog/ai-catalog.repository.js';

export interface ChainModel {
  /** Whose catalog it comes from. */
  provider: string;
  /** The id the provider knows it by. */
  modelId: string;
}

@Injectable()
export class AiModelChainRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The models of the shared provider an admin switched on, first to last. A paid one is never
   * among them, whatever its switch says: a fallback must not cost money. Nor is one without
   * structured outputs: every scenario asks for JSON.
   */
  list(): Promise<ChainModel[]> {
    return this.prisma.aiModel.findMany({
      where: {
        provider: CATALOG_PROVIDER,
        enabled: true,
        isFree: true,
        supportsStructuredOutputs: true,
      },
      // Every priority is 0 until an admin orders them: the id keeps the order stable.
      orderBy: [{ priority: 'asc' }, { id: 'asc' }],
      select: { provider: true, modelId: true },
    });
  }
}

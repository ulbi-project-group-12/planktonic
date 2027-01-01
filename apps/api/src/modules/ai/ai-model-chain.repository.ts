import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { WorkerEnv } from '../../core/config/worker-env.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { isOpenRouter } from './catalog/ai-catalog.client.js';
import { CATALOG_PROVIDER } from './catalog/ai-catalog.repository.js';

export interface ChainModel {
  /** Whose catalog it comes from. */
  provider: string;
  /** The id the provider knows it by. */
  modelId: string;
}

@Injectable()
export class AiModelChainRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<WorkerEnv, true>,
  ) {}

  /**
   * The models of the shared provider an admin switched on, first to last. A paid one is never
   * among them, whatever its switch says: a fallback must not cost money. Nor is one without
   * structured outputs: every scenario asks for JSON. None at all when OPENAI_BASE_URL no longer
   * leads to the catalog's provider: another one knows neither these ids nor that they are free.
   */
  async list(): Promise<ChainModel[]> {
    const baseUrl = this.config.get('OPENAI_BASE_URL', { infer: true });
    return baseUrl && isOpenRouter(baseUrl) ? this.switchedOn() : [];
  }

  /** The same whatever the endpoint is, for the api: its environment does not name one. */
  switchedOn(): Promise<ChainModel[]> {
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

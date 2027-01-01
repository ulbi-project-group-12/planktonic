import { Injectable } from '@nestjs/common';
import { AiModelBreaker } from './ai-model-breaker.js';
import { AiModelChainRepository } from './ai-model-chain.repository.js';

/** How long the overloaded models keep a request waiting, for the time shown to its author (UL-869). */
@Injectable()
export class AiModelRest {
  constructor(
    private readonly repository: AiModelChainRepository,
    private readonly breaker: AiModelBreaker,
  ) {}

  /** 0 also when nobody can say: the estimate is then the gate's alone. Never throws. */
  async leftMs(): Promise<number> {
    try {
      const models = await this.repository.switchedOn();
      return models.length === 0 ? 0 : ((await this.breaker.restOf(models)) ?? 0);
    } catch {
      return 0;
    }
  }
}

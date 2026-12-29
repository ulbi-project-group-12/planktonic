import { ConfigService } from '@nestjs/config';
import type { Env } from '../../core/config/env.js';
import { AiTokenBudget } from './ai-token-budget.js';

/** The api reserves, the worker and its sweep settle (UL-386). */
export const aiTokenBudgetProvider = {
  provide: AiTokenBudget,
  inject: [ConfigService],
  useFactory: (config: ConfigService<Env, true>) =>
    new AiTokenBudget(config.get('REDIS_URL', { infer: true })),
};

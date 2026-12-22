import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccessModule } from '../../core/access/access.module.js';
import type { WorkerEnv } from '../../core/config/worker-env.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { AiCancelBus } from './ai-cancel.bus.js';
import { AiGenerateProcessor } from './ai-generate.processor.js';
import { AI_HANDLERS, type AiHandler } from './ai-handler.js';
import { AiProvider, aiProviderConfigFromEnv } from './ai-provider.js';
import { AiRequestsController } from './ai-requests.controller.js';
import { AiRequestsRepository } from './ai-requests.repository.js';
import { AiRequestsService } from './ai-requests.service.js';
import { AiScopeAccess } from './ai-scope-access.js';

/**
 * The AI assistant's REST surface (phase 13): stores requests and enqueues `ai.generate`. The
 * worker side is `AiWorkerModule` below.
 */
@Module({
  imports: [AccessModule, QueueModule.forFeature(QUEUES.aiGenerate), RateLimitModule],
  controllers: [AiRequestsController],
  providers: [AiRequestsService, AiRequestsRepository, AiScopeAccess, AiCancelBus],
})
export class AiModule {}

/**
 * Worker side: the `ai.generate` processor (UL-384) and the chat client built from
 * OPENAI_BASE_URL, OPENAI_API_KEY and AI_CHAT_MODEL (UL-382). Imported by WorkerModule only: the
 * api never holds the LLM key, and its env schema does not even read these variables
 * (core/config/worker-env.ts). Scenario handlers join `AI_HANDLERS` as they land.
 */
@Module({
  imports: [AccessModule, QueueModule.forFeature(QUEUES.aiGenerate)],
  providers: [
    {
      provide: AiProvider,
      inject: [ConfigService],
      useFactory: (config: ConfigService<WorkerEnv, true>) =>
        new AiProvider(
          aiProviderConfigFromEnv({
            OPENAI_BASE_URL: config.get('OPENAI_BASE_URL', { infer: true }),
            OPENAI_API_KEY: config.get('OPENAI_API_KEY', { infer: true }),
            AI_CHAT_MODEL: config.get('AI_CHAT_MODEL', { infer: true }),
          }),
        ),
    },
    { provide: AI_HANDLERS, useValue: [] satisfies AiHandler[] },
    AiRequestsRepository,
    AiScopeAccess,
    AiCancelBus,
    AiGenerateProcessor,
  ],
  exports: [AiProvider],
})
export class AiWorkerModule {}

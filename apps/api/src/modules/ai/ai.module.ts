import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccessModule } from '../../core/access/access.module.js';
import type { WorkerEnv } from '../../core/config/worker-env.js';
import { MetricsModule } from '../../core/metrics/metrics.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import { AiCancelBus } from './ai-cancel.bus.js';
import { AiCitationAccess } from './ai-citation-access.js';
import { AiGenerateProcessor } from './ai-generate.processor.js';
import { AI_HANDLERS, type AiHandler } from './ai-handler.js';
import { AiModelBreaker } from './ai-model-breaker.js';
import { AiModelChain } from './ai-model-chain.js';
import { AiModelChainRepository } from './ai-model-chain.repository.js';
import { AiProvider, aiProviderConfigFromEnv } from './ai-provider.js';
import { AiRequestsController } from './ai-requests.controller.js';
import { AiRequestsRepository } from './ai-requests.repository.js';
import { AiRequestsService } from './ai-requests.service.js';
import { AiScopeAccess } from './ai-scope-access.js';
import { AiSourcesRepository } from './ai-sources.repository.js';
import { TaskDraftsHandler } from './handlers/task-drafts.handler.js';
import { ProviderGate } from './provider-gate.js';

/** The api reads the gate (quota, queue estimate), the worker also takes its slots. */
const providerGate = {
  provide: ProviderGate,
  inject: [ConfigService, SettingsService],
  useFactory: (config: ConfigService<WorkerEnv, true>, settings: SettingsService) =>
    new ProviderGate(config.get('REDIS_URL', { infer: true }), settings),
};

/**
 * The AI assistant's REST surface (phase 13): stores requests and enqueues `ai.generate`. The
 * worker side is `AiWorkerModule` below.
 */
@Module({
  imports: [AccessModule, QueueModule.forFeature(QUEUES.aiGenerate), RateLimitModule],
  controllers: [AiRequestsController],
  providers: [
    AiRequestsService,
    AiRequestsRepository,
    AiScopeAccess,
    AiSourcesRepository,
    AiCitationAccess,
    AiCancelBus,
    providerGate,
  ],
})
export class AiModule {}

/**
 * Worker side: the `ai.generate` processor (UL-384) and the chat client built from
 * OPENAI_BASE_URL, OPENAI_API_KEY and AI_CHAT_MODEL (UL-382). Imported by WorkerModule only: the
 * api never holds the LLM key, and its env schema does not even read these variables
 * (core/config/worker-env.ts). Scenario handlers join `AI_HANDLERS` as they land.
 */
@Module({
  imports: [AccessModule, MetricsModule, QueueModule.forFeature(QUEUES.aiGenerate)],
  providers: [
    providerGate,
    {
      provide: AiProvider,
      inject: [ConfigService, ProviderGate],
      useFactory: (config: ConfigService<WorkerEnv, true>, gate: ProviderGate) =>
        new AiProvider(
          aiProviderConfigFromEnv({
            OPENAI_BASE_URL: config.get('OPENAI_BASE_URL', { infer: true }),
            OPENAI_API_KEY: config.get('OPENAI_API_KEY', { infer: true }),
            AI_CHAT_MODEL: config.get('AI_CHAT_MODEL', { infer: true }),
          }),
          gate,
        ),
    },
    AiSourcesRepository,
    TaskDraftsHandler,
    {
      provide: AI_HANDLERS,
      inject: [TaskDraftsHandler],
      useFactory: (...handlers: AiHandler[]) => handlers,
    },
    AiRequestsRepository,
    AiScopeAccess,
    AiCancelBus,
    AiGenerateProcessor,
    // The model chain (UL-548): what the handlers call.
    {
      provide: AiModelBreaker,
      inject: [ConfigService, SettingsService],
      useFactory: (config: ConfigService<WorkerEnv, true>, settings: SettingsService) =>
        new AiModelBreaker(config.get('REDIS_URL', { infer: true }), settings),
    },
    AiModelChainRepository,
    AiModelChain,
  ],
  exports: [AiProvider],
})
export class AiWorkerModule {}

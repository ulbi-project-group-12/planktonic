import { Module, type Provider } from '@nestjs/common';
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
import { AiEmbedder, aiEmbedderConfigFromEnv } from './ai-embedder.js';
import { AiGateWaiters } from './ai-gate-waiters.js';
import { AiGenerateProcessor } from './ai-generate.processor.js';
import { AI_HANDLERS, type AiHandler } from './ai-handler.js';
import { AiModelBreaker } from './ai-model-breaker.js';
import { AiModelChain } from './ai-model-chain.js';
import { AiModelChainRepository } from './ai-model-chain.repository.js';
import { AiModelRest } from './ai-model-rest.js';
import { AiOwnProviders } from './ai-own-provider.js';
import { AiProvider, aiProviderConfigFromEnv } from './ai-provider.js';
import { AiProviderChecks } from './ai-provider-check.js';
import { AiProviderCheckProcessor } from './ai-provider-check.processor.js';
import { AiRequestsController } from './ai-requests.controller.js';
import { AiRequestsRepository } from './ai-requests.repository.js';
import { AiRequestsService } from './ai-requests.service.js';
import { AiScopeAccess } from './ai-scope-access.js';
import { AiSourcesRepository } from './ai-sources.repository.js';
import { AiTokenBudget } from './ai-token-budget.js';
import { aiTokenBudgetProvider } from './ai-token-budget.provider.js';
import { CatchupHandler } from './handlers/catchup.handler.js';
import { QaHandler } from './handlers/qa.handler.js';
import { TaskDraftsHandler } from './handlers/task-drafts.handler.js';
import { AiChunkRepository } from './index/ai-chunk.repository.js';
import { AI_INDEX_JOBS, type AiIndexJobHandler } from './index/ai-index-job.js';
import { AiIndexProcessor } from './index/ai-index.processor.js';
import { ChannelIndexHandler } from './index/channel-index.handler.js';
import { ChannelWindowsHandler } from './index/channel-windows.handler.js';
import { DecisionIndexHandler } from './index/decision-index.handler.js';
import { ProjectIndexHandler } from './index/project-index.handler.js';
import { StandupAnswerIndexHandler } from './index/standup-answer-index.handler.js';
import { TaskIndexHandler } from './index/task-index.handler.js';
import { ThreadIndexHandler } from './index/thread-index.handler.js';
import { ProviderGate } from './provider-gate.js';
import { AiRetrievalRepository } from './retrieval/ai-retrieval.repository.js';
import { AiRetrievalService } from './retrieval/ai-retrieval.service.js';
import { AiDecisionSources } from './sources/ai-decision-sources.js';
import { AiMessageSources } from './sources/ai-message-sources.js';
import { AiTaskSources } from './sources/ai-task-sources.js';
import { WorkspaceAiSettingsController } from './workspace-ai-settings.controller.js';
import { WorkspaceAiSettingsRepository } from './workspace-ai-settings.repository.js';
import { WorkspaceAiSettingsService } from './workspace-ai-settings.service.js';

/** The api reads the gate (quota, queue estimate), the worker also takes its slots. */
const providerGate = {
  provide: ProviderGate,
  inject: [ConfigService, SettingsService],
  useFactory: (config: ConfigService<WorkerEnv, true>, settings: SettingsService) =>
    new ProviderGate(config.get('REDIS_URL', { infer: true }), settings),
};

/**
 * The api reads the breakers for the time it tells the author of a waiting request and for the admin's
 * list of models, and sets one when an admin says so (UL-951).
 */
const modelRest: Provider[] = [
  {
    provide: AiModelBreaker,
    inject: [ConfigService, SettingsService],
    useFactory: (config: ConfigService<WorkerEnv, true>, settings: SettingsService) =>
      new AiModelBreaker(config.get('REDIS_URL', { infer: true }), settings),
  },
  AiModelChainRepository,
  AiModelRest,
];

/** Every queue whose jobs may sleep at the gate (`AiGateWaiters`). */
const gateQueues = QueueModule.forFeature(
  QUEUES.aiGenerate,
  QUEUES.standupSummarize,
  QUEUES.aiIndex,
);

/**
 * The AI assistant's REST surface (phase 13): stores requests and enqueues `ai.generate`, and stores
 * the own provider of a workspace (UL-537). The worker side is `AiWorkerModule` below.
 */
@Module({
  imports: [
    AccessModule,
    gateQueues,
    QueueModule.forFeature(QUEUES.aiProviderCheck),
    RateLimitModule,
  ],
  controllers: [AiRequestsController, WorkspaceAiSettingsController],
  providers: [
    AiRequestsService,
    AiRequestsRepository,
    AiScopeAccess,
    AiSourcesRepository,
    AiCitationAccess,
    WorkspaceAiSettingsService,
    WorkspaceAiSettingsRepository,
    AiProviderChecks,
    AiCancelBus,
    providerGate,
    AiGateWaiters,
    aiTokenBudgetProvider,
    ...modelRest,
  ],
  // The second to the fourth for the standup summary (UL-407), which has a table and routes of its
  // own; the gate and its waiters for the admin's release of a pause (UL-848), the breaker for the
  // admin's list of models (UL-951).
  exports: [
    AiRequestsService,
    AiCitationAccess,
    AiTokenBudget,
    ProviderGate,
    AiGateWaiters,
    AiModelBreaker,
  ],
})
export class AiModule {}

/**
 * What the worker's AI runs on, without its BullMQ processors: `AiWorkerModule` below adds them, and
 * the eval command of the server CLI (UL-400) takes the same list without them.
 */
export const AI_PIPELINE_PROVIDERS: Provider[] = [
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
  {
    provide: AiEmbedder,
    inject: [ConfigService, ProviderGate],
    useFactory: (config: ConfigService<WorkerEnv, true>, gate: ProviderGate) =>
      new AiEmbedder(
        aiEmbedderConfigFromEnv({
          EMBED_BASE_URL: config.get('EMBED_BASE_URL', { infer: true }),
          EMBED_API_KEY: config.get('EMBED_API_KEY', { infer: true }),
          AI_EMBED_MODEL: config.get('AI_EMBED_MODEL', { infer: true }),
          EMBED_DIM: config.get('EMBED_DIM', { infer: true }),
          AI_EMBED_BATCH_SIZE: config.get('AI_EMBED_BATCH_SIZE', { infer: true }),
          AI_SHARED_EMBED_TPD: config.get('AI_SHARED_EMBED_TPD', { infer: true }),
          AI_SHARED_EMBED_RPM: config.get('AI_SHARED_EMBED_RPM', { infer: true }),
        }),
        gate,
      ),
  },
  AiSourcesRepository,
  TaskDraftsHandler,
  QaHandler,
  CatchupHandler,
  {
    provide: AI_HANDLERS,
    inject: [TaskDraftsHandler, QaHandler, CatchupHandler],
    useFactory: (...handlers: AiHandler[]) => handlers,
  },
  AiRequestsRepository,
  AiScopeAccess,
  AiCancelBus,
  // The model chain (UL-548): what the handlers call.
  ...modelRest,
  AiModelChain,
  // The own providers of workspaces (UL-950): only the chain asks them, and the check of one (UL-1125).
  WorkspaceAiSettingsRepository,
  {
    provide: AiOwnProviders,
    inject: [WorkspaceAiSettingsRepository, ProviderGate, SettingsService, ConfigService],
    useFactory: (
      repository: WorkspaceAiSettingsRepository,
      gate: ProviderGate,
      settings: SettingsService,
      config: ConfigService<WorkerEnv, true>,
    ) =>
      new AiOwnProviders(repository, gate, settings, {
        AI_KEYS_ENCRYPTION_KEYS: config.get('AI_KEYS_ENCRYPTION_KEYS', { infer: true }),
        AI_BYOK_ALLOWED_HOSTS: config.get('AI_BYOK_ALLOWED_HOSTS', { infer: true }),
        AI_BYOK_CLOSED_ADDRESSES: config.get('AI_BYOK_CLOSED_ADDRESSES', { infer: true }),
      }),
  },
  // The search index (UL-387): a new source adds its handler to both places.
  AiChunkRepository,
  ChannelIndexHandler,
  ChannelWindowsHandler,
  ThreadIndexHandler,
  TaskIndexHandler,
  DecisionIndexHandler,
  StandupAnswerIndexHandler,
  ProjectIndexHandler,
  {
    provide: AI_INDEX_JOBS,
    inject: [
      ChannelIndexHandler,
      ChannelWindowsHandler,
      ThreadIndexHandler,
      TaskIndexHandler,
      DecisionIndexHandler,
      StandupAnswerIndexHandler,
      ProjectIndexHandler,
    ],
    useFactory: (...handlers: AiIndexJobHandler[]) => handlers,
  },
  // The search over ai_chunks (UL-393), for the handlers of this module only.
  AiRetrievalRepository,
  AiRetrievalService,
  // Messages, tasks and decisions as sources of a prompt (UL-946, UL-391, UL-392), for the handlers
  // of this module only.
  AiMessageSources,
  AiTaskSources,
  AiDecisionSources,
  aiTokenBudgetProvider,
];

/**
 * Worker side: the `ai.generate` processor (UL-384) and the chat client built from
 * OPENAI_BASE_URL, OPENAI_API_KEY and AI_CHAT_MODEL (UL-382), and the embedding client built from
 * the EMBED_* ones (UL-387). Imported by WorkerModule only: the api never holds a provider key, and
 * its env schema does not even read these variables (core/config/worker-env.ts). Scenario handlers
 * join `AI_HANDLERS` as they land.
 */
@Module({
  imports: [
    AccessModule,
    MetricsModule,
    gateQueues,
    QueueModule.forFeature(QUEUES.aiProviderCheck),
  ],
  providers: [
    ...AI_PIPELINE_PROVIDERS,
    AiGenerateProcessor,
    AiIndexProcessor,
    AiProviderCheckProcessor,
    AiGateWaiters,
  ],
  // The last three for the standup summary (UL-407), whose processor is a provider of WorkerModule.
  // Not AiProvider: a text goes to a chat model through AiModelChain only.
  exports: [AiEmbedder, AiModelChain, AiTokenBudget, ProviderGate],
})
export class AiWorkerModule {}

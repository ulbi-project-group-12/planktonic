import { getQueueToken } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { AuditModule } from '../../core/audit/audit.module.js';
import { appConfigModule } from '../../core/config/config.module.js';
import { validateWorkerEnv } from '../../core/config/worker-env.js';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { PrismaModule } from '../../core/prisma/prisma.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { SettingsModule } from '../../core/settings/settings.module.js';
import { AI_PIPELINE_PROVIDERS } from '../../modules/ai/ai.module.js';
import { AiGateWaiters } from '../../modules/ai/ai-gate-waiters.js';
import { AiCitationAccess } from '../../modules/ai/ai-citation-access.js';
import { AiRequestsService } from '../../modules/ai/ai-requests.service.js';
import { AiEvalRepository } from './ai-eval.repository.js';
import { AiEvalService } from './ai-eval.service.js';

const nothing = () => Promise.resolve(undefined);

/**
 * `ai eval` (UL-400): the worker's AI pipeline and the api's request service in one application
 * context. No BullModule, so no processor takes a job and nothing is queued: the command runs its
 * own requests. Nobody is connected as an eval user, so status events go nowhere.
 */
@Module({
  imports: [
    appConfigModule(validateWorkerEnv),
    PrismaModule,
    AuditModule,
    SettingsModule,
    AccessModule,
    RateLimitModule,
  ],
  providers: [
    ...AI_PIPELINE_PROVIDERS,
    AiRequestsService,
    AiCitationAccess,
    MetricsService,
    { provide: getQueueToken(QUEUES.aiGenerate), useValue: { add: nothing, remove: nothing } },
    { provide: AiGateWaiters, useValue: { lineShortened: () => undefined } },
    {
      provide: RealtimePublisher,
      useValue: { publish: () => undefined, publishToUsers: () => undefined },
    },
    AiEvalRepository,
    AiEvalService,
  ],
})
export class AiEvalModule {}

import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { SentryModule } from '@sentry/nestjs/setup';
import { AccessModule } from './core/access/access.module.js';
import { AuditModule } from './core/audit/audit.module.js';
import { appConfigModule } from './core/config/config.module.js';
import { validateWorkerEnv } from './core/config/worker-env.js';
import { InstanceModule } from './core/instance/instance.module.js';
import { LoggingModule } from './core/logging/logging.module.js';
import { MetricsModule } from './core/metrics/metrics.module.js';
import { OutboxRelayProcessor } from './core/outbox/outbox-relay.processor.js';
import { OutboxRelayService } from './core/outbox/outbox-relay.service.js';
import { OutboxModule } from './core/outbox/outbox.module.js';
import { PrismaModule } from './core/prisma/prisma.module.js';
import { WorkerRealtimeModule } from './core/realtime/worker-realtime.module.js';
import { QueueMetrics } from './core/queue/queue-metrics.js';
import { QUEUES } from './core/queue/queue-names.js';
import { QueueModule } from './core/queue/queue.module.js';
import { SettingsModule } from './core/settings/settings.module.js';
import { WorkerMaintenance } from './core/settings/worker-maintenance.js';
import { StorageModule } from './core/storage/storage.module.js';
import { AccountLetterWorkerModule } from './modules/admin/account-letter.worker-module.js';
import { AiWorkerModule } from './modules/ai/ai.module.js';
import { AiRequestSweepModule } from './modules/ai/sweep/ai-request-sweep.module.js';
import { AiCatalogClient } from './modules/ai/catalog/ai-catalog.client.js';
import { AiCatalogRepository } from './modules/ai/catalog/ai-catalog.repository.js';
import { AiCatalogSyncProcessor } from './modules/ai/catalog/ai-catalog-sync.processor.js';
import { ExpiredLinksRepository } from './modules/auth/expired-links/expired-links.repository.js';
import { ExpiredLinksSweepProcessor } from './modules/auth/expired-links/expired-links-sweep.processor.js';
import { TwoFactorRecoveryWorkerModule } from './modules/auth/two-factor/two-factor-recovery.worker-module.js';
import { FilePreviewProcessor } from './modules/files/file-preview.processor.js';
import { FileSweepProcessor } from './modules/files/file-sweep.processor.js';
import { FilesRepository } from './modules/files/files.repository.js';
import { GithubWorkerModule } from './modules/github/github-worker.module.js';
import { NotificationsWorkerModule } from './modules/notifications/notifications.worker-module.js';
import { PushWorkerModule } from './modules/push/push.module.js';
import { QueueDebugProcessor } from './modules/queue-debug/queue-debug.processor.js';
import { RetentionRepository } from './modules/retention/retention.repository.js';
import { RetentionSweepProcessor } from './modules/retention/retention-sweep.processor.js';
import { ScheduledMessagesWorkerModule } from './modules/scheduled-messages/scheduled-messages.worker-module.js';
import { StandupRemindProcessor } from './modules/standups/standup-remind.processor.js';
import { StandupSummarizeProcessor } from './modules/standups/standup-summarize.processor.js';
import { StandupSummaryRepository } from './modules/standups/standup-summary.repository.js';
import { StandupRunRepository } from './modules/standups/standup-run.repository.js';
import { StandupScheduleRepository } from './modules/standups/standup-schedule.repository.js';
import { StandupSchedulerReconciler } from './modules/standups/standup-scheduler.reconciler.js';
import { StandupSchedulerService } from './modules/standups/standup-scheduler.service.js';
import { TaskAssignedProcessor } from './modules/tasks/task-assigned.processor.js';
import { TaskBlockedProcessor } from './modules/tasks/task-blocked.processor.js';
import { TaskDeadlineProcessor } from './modules/tasks/task-deadline.processor.js';
import { TaskDeadlineRepository } from './modules/tasks/task-deadline.repository.js';
import { TaskDueSoonProcessor } from './modules/tasks/task-due-soon.processor.js';
import { TaskNotifierRepository } from './modules/tasks/task-notifier.repository.js';
import { TaskNotifierService } from './modules/tasks/task-notifier.service.js';
import { VoiceWorkerModule } from './modules/voice/voice.worker-module.js';

/**
 * The worker process (worker.ts, UL-254): the same Nest codebase as the api, started as an
 * application context, so it has no HTTP server, no Socket.IO and no Swagger, and its own Redis
 * connections. BullMQ processors are providers of this module only: a Worker exists only for a
 * `@Processor` class in the running app, so the api, which never imports this module, never takes
 * a job (worker.module.spec.ts).
 *
 * A new queue: name it in `QUEUES`, enqueue from an api module that imports
 * `QueueModule.forFeature(name)`, and list its processor below with the queue in `forFeature`.
 */
@Module({
  imports: [
    SentryModule.forRoot(),
    // The shared env plus the worker-only variables (the LLM key, UL-382).
    appConfigModule(validateWorkerEnv),
    InstanceModule,
    LoggingModule,
    MetricsModule,
    PrismaModule,
    // A job that notifies checks again what the person may read (UL-345).
    AccessModule,
    OutboxModule,
    WorkerRealtimeModule,
    AuditModule,
    // System settings (UL-545): jobs read the snapshot; maintenance mode pauses every worker.
    SettingsModule,
    DiscoveryModule,
    QueueModule.forRoot('worker'),
    StorageModule,
    // Every queue: QueueMetrics counts each one (UL-258), and the outbox relay writes to its
    // targets (UL-256), processed here or not.
    QueueModule.forFeature(...Object.values(QUEUES)),
    ScheduledMessagesWorkerModule,
    TwoFactorRecoveryWorkerModule,
    GithubWorkerModule,
    // Push notifications (UL-497).
    PushWorkerModule,
    // The notification center's writer and its source handlers (UL-341).
    NotificationsWorkerModule,
    // The chat client (UL-382): only the worker calls the model.
    AiWorkerModule,
    AiRequestSweepModule,
    // Durable LiveKit voice access revocations and recovery (UL-767).
    VoiceWorkerModule,
    // Letters about a ban and an unban (UL-565).
    AccountLetterWorkerModule,
  ],
  providers: [
    WorkerMaintenance,
    QueueDebugProcessor,
    // Task events and the notifications they make (UL-345).
    TaskNotifierRepository,
    TaskNotifierService,
    TaskAssignedProcessor,
    TaskBlockedProcessor,
    // The hourly scan for near deadlines and the event it writes (UL-309).
    TaskDeadlineRepository,
    TaskDeadlineProcessor,
    TaskDueSoonProcessor,
    OutboxRelayService,
    OutboxRelayProcessor,
    // Image previews (UL-266) and the hourly sweep of orphaned files (UL-766).
    FilesRepository,
    FilePreviewProcessor,
    FileSweepProcessor,
    // The hourly sweep of long-expired password reset and sign-in links (UL-811).
    ExpiredLinksRepository,
    ExpiredLinksSweepProcessor,
    // The hourly clean-up of old service rows (UL-910).
    RetentionRepository,
    RetentionSweepProcessor,
    // The sync of the provider's model catalog into `ai_models` (UL-547).
    AiCatalogClient,
    AiCatalogRepository,
    AiCatalogSyncProcessor,
    QueueMetrics,
    StandupRemindProcessor,
    StandupRunRepository,
    StandupScheduleRepository,
    StandupSchedulerService,
    StandupSchedulerReconciler,
    // The AI summary of a standup day (UL-407).
    StandupSummaryRepository,
    StandupSummarizeProcessor,
  ],
})
export class WorkerModule {}

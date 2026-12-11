import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { SentryModule } from '@sentry/nestjs/setup';
import { AuditModule } from './core/audit/audit.module.js';
import { appConfigModule } from './core/config/config.module.js';
import { InstanceModule } from './core/instance/instance.module.js';
import { LoggingModule } from './core/logging/logging.module.js';
import { outboxQueues } from './core/outbox/outbox-events.js';
import { OutboxRelayProcessor } from './core/outbox/outbox-relay.processor.js';
import { OutboxRelayService } from './core/outbox/outbox-relay.service.js';
import { OutboxModule } from './core/outbox/outbox.module.js';
import { PrismaModule } from './core/prisma/prisma.module.js';
import { QUEUES } from './core/queue/queue-names.js';
import { QueueModule } from './core/queue/queue.module.js';
import { WorkerRealtimeModule } from './core/realtime/worker-realtime.module.js';
import { SettingsModule } from './core/settings/settings.module.js';
import { WorkerMaintenance } from './core/settings/worker-maintenance.js';
import { StorageModule } from './core/storage/storage.module.js';
import { FilePreviewProcessor } from './modules/files/file-preview.processor.js';
import { FilesRepository } from './modules/files/files.repository.js';
import { QueueDebugProcessor } from './modules/queue-debug/queue-debug.processor.js';
import { TaskAssignedProcessor } from './modules/tasks/task-assigned.processor.js';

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
    appConfigModule(),
    InstanceModule,
    LoggingModule,
    PrismaModule,
    OutboxModule,
    WorkerRealtimeModule,
    AuditModule,
    // System settings (UL-545): jobs read the snapshot; maintenance mode pauses every worker.
    SettingsModule,
    DiscoveryModule,
    QueueModule.forRoot('worker'),
    StorageModule,
    // Every queue the outbox relay writes to (UL-256), plus the ones processed here.
    QueueModule.forFeature(
      ...new Set([QUEUES.debugPing, QUEUES.outboxRelay, QUEUES.filesProcess, ...outboxQueues()]),
    ),
  ],
  providers: [
    WorkerMaintenance,
    QueueDebugProcessor,
    TaskAssignedProcessor,
    OutboxRelayService,
    OutboxRelayProcessor,
    // Image previews (UL-266).
    FilesRepository,
    FilePreviewProcessor,
  ],
})
export class WorkerModule {}

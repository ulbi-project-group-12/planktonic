import { Module } from '@nestjs/common';
import { SentryModule } from '@sentry/nestjs/setup';
import { appConfigModule } from './core/config/config.module.js';
import { InstanceModule } from './core/instance/instance.module.js';
import { LoggingModule } from './core/logging/logging.module.js';
import { MetricsModule } from './core/metrics/metrics.module.js';
import { QueueMetrics } from './core/queue/queue-metrics.js';
import { QUEUES } from './core/queue/queue-names.js';
import { QueueModule } from './core/queue/queue.module.js';
import { QueueDebugProcessor } from './modules/queue-debug/queue-debug.processor.js';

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
    MetricsModule,
    QueueModule.forRoot('worker'),
    // Every queue, so QueueMetrics can count each one (UL-258), processed here or not.
    QueueModule.forFeature(...Object.values(QUEUES)),
  ],
  providers: [QueueDebugProcessor, QueueMetrics],
})
export class WorkerModule {}

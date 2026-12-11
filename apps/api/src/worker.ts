// Worker entry point of @app/api (UL-254, STACK §3): runs the BullMQ processors of WorkerModule in
// a process of its own, next to the api replicas. No HTTP listener: the Nest application context
// only, so nothing here is reachable from outside.

// First: the error-reporting SDK is set up before any other module is evaluated (UL-176).
import './instrument.js';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import * as Sentry from '@sentry/nestjs';
import { Logger as PinoAppLogger } from 'nestjs-pino';
import { startWorkerMetrics } from './core/metrics/worker-metrics.setup.js';
import { WorkerModule } from './worker.module.js';

async function bootstrap(): Promise<void> {
  // abortOnError: false makes a startup failure (an invalid environment included) reject here
  // instead of Nest calling process.exit, so the catch below sets the exit code.
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    abortOnError: false,
    bufferLogs: true,
  });

  try {
    app.useLogger(app.get(PinoAppLogger));
    app.flushLogs();
    // SIGTERM and SIGINT close the app: workers stop taking jobs, then queues and Redis close.
    app.enableShutdownHooks();
    // Runs onModuleInit, where @nestjs/bullmq starts a BullMQ Worker per processor.
    await app.init();
    // Prometheus: bullmq_queue_jobs and the Node.js defaults (UL-258), when metrics are on.
    await startWorkerMetrics(app);
    Logger.log('Worker started', 'Bootstrap');
  } catch (error) {
    try {
      await app.close();
    } catch (closeError) {
      Logger.error(
        'Failed to close worker after startup error',
        closeError instanceof Error ? closeError.stack : String(closeError),
        'Bootstrap',
      );
    }

    throw error;
  }
}

bootstrap().catch((error: unknown) => {
  Logger.error(
    `Worker failed to start: ${error instanceof Error ? error.message : String(error)}`,
    error instanceof Error ? error.stack : undefined,
    'Bootstrap',
  );
  // A no-op without SENTRY_DSN. The pending send keeps the process alive until it is out.
  Sentry.captureException(error);
  void Sentry.flush(2000);

  process.exitCode = 1;
});

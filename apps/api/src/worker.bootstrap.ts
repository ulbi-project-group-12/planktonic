import { Logger, type Type } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import * as Sentry from '@sentry/nestjs';
import { Logger as PinoAppLogger } from 'nestjs-pino';
import type { Env } from './core/config/env.js';
import { startWorkerMetrics } from './core/metrics/worker-metrics.setup.js';
import { startHeartbeat } from './core/queue/worker-heartbeat.js';
import { armShutdownDeadline, WORKER_SHUTDOWN_SIGNALS } from './core/queue/worker-shutdown.js';

/**
 * Starts a worker process around `rootModule` (worker.ts passes WorkerModule; the UL-255
 * integration test passes a module with a slow test processor, to stop a real process with
 * SIGTERM). No HTTP listener: the Nest application context only.
 */
async function bootstrap(rootModule: Type): Promise<void> {
  // abortOnError: false makes a startup failure (an invalid environment included) reject here
  // instead of Nest calling process.exit, so the catch below sets the exit code.
  const app = await NestFactory.createApplicationContext(rootModule, {
    abortOnError: false,
    bufferLogs: true,
  });
  let disarm: (() => void) | undefined;

  try {
    app.useLogger(app.get(PinoAppLogger));
    app.flushLogs();
    // SIGTERM and SIGINT close the app (UL-255): @nestjs/bullmq's onModuleDestroy closes every
    // Worker, which stops taking jobs and waits for the active ones; then the queues, Redis and
    // Postgres close in onApplicationShutdown. useProcessExit ends the process with code 0 once
    // that is done (without it Nest re-sends the signal to itself: exit code 143).
    app.enableShutdownHooks([...WORKER_SHUTDOWN_SIGNALS], { useProcessExit: true });
    // The wait above has no limit of its own: this exits anyway after WORKER_SHUTDOWN_TIMEOUT_MS,
    // before the container's stop_grace_period ends in SIGKILL (core/queue/worker-shutdown.ts).
    const config = app.get<ConfigService<Env, true>>(ConfigService);
    disarm = armShutdownDeadline({
      timeoutMs: config.get('WORKER_SHUTDOWN_TIMEOUT_MS', { infer: true }),
      onSignal: (signal, timeoutMs) => {
        Logger.log(
          `${signal} received: taking no new jobs, waiting up to ${String(timeoutMs)} ms for the active ones`,
          'Shutdown',
        );
      },
      onTimeout: (timeoutMs) => {
        Logger.warn(
          `Active jobs did not finish within ${String(timeoutMs)} ms, exiting: they run again as stalled jobs after the restart`,
          'Shutdown',
        );
      },
    });
    // Runs onModuleInit, where @nestjs/bullmq starts a BullMQ Worker per processor.
    await app.init();
    // Prometheus: bullmq_queue_jobs and the Node.js defaults (UL-258), when metrics are on.
    await startWorkerMetrics(app);
    // The container's liveness signal (UL-257): only once the processors run.
    const heartbeatFile = config.get('WORKER_HEARTBEAT_FILE', { infer: true });
    if (heartbeatFile !== undefined) {
      startHeartbeat(heartbeatFile, (error) => {
        Logger.error(
          `Cannot write the heartbeat file ${heartbeatFile}: ${error instanceof Error ? error.message : String(error)}`,
          undefined,
          'Heartbeat',
        );
      });
    }
    Logger.log('Worker started', 'Bootstrap');
  } catch (error) {
    disarm?.();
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

/** Starts the worker; a startup failure is logged, reported and ends the process with code 1. */
export function runWorker(rootModule: Type): void {
  bootstrap(rootModule).catch((error: unknown) => {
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
}

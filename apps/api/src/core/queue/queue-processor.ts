import { OnWorkerEvent, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';

/**
 * Base of every processor (UL-254). A subclass adds `@Processor(QUEUES.x)`, implements
 * `process(job, token)` and is listed in `WorkerModule` providers, never in a module the api
 * imports. Processors run in the worker's own DI container (no sandboxed processors: those have
 * no DI), so they inject services as usual. `token` is the job's lock token: a processor that has
 * to postpone a job without spending an attempt passes it to `job.moveToDelayed(ts, token)` and
 * throws BullMQ's `DelayedError`.
 *
 * This base logs what the Worker reports: a failed attempt (BullMQ retries it if attempts are
 * left) and Worker errors such as a lost Redis connection. Without an 'error' listener BullMQ
 * prints those with console.error, outside the JSON logs.
 */
export abstract class QueueProcessor extends WorkerHost {
  protected readonly logger = new Logger(this.constructor.name);

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    const id = job?.id ?? 'unknown';
    const attempt = String(job?.attemptsMade ?? 0);
    this.logger.warn(
      `Job ${id} of ${this.worker.name} failed (attempt ${attempt}): ${error.message}`,
    );
  }

  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(`Worker ${this.worker.name}: ${error.message}`, error.stack);
  }
}

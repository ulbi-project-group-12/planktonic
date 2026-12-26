import { Processor } from '@nestjs/bullmq';
import { type Job, UnrecoverableError } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { GithubDeliveryRepository } from './github-delivery.repository.js';
import type { GithubWebhookJob } from './github-delivery.service.js';
import { GithubEventRouter } from './github-event-router.js';
import { GithubDeliveryIgnored, isHandledGithubEvent } from './github-events.js';

/** How a job ended; the job's return value, for logs and tests. */
export type GithubDeliveryResult = 'DONE' | 'IGNORED' | 'SKIPPED';

/**
 * Worker side of `github.webhook` (UL-319, architecture §10): reads the delivery the route stored
 * (UL-318), and
 * - IGNORED: the event or action is not one §8 lists, or a handler threw `GithubDeliveryIgnored`;
 * - DONE: every handler of the event and action succeeded (none yet is fine: they arrive
 *   ticket by ticket);
 * - FAILED: the last of the job's attempts failed (5, exponential pauses, set by the route), or a
 *   handler threw `UnrecoverableError`; the row keeps the error and the attempt count.
 * A failure before the last attempt is thrown back to BullMQ, which retries it. A provider of
 * `WorkerModule` only (through `GithubWorkerModule`), so the api never runs it.
 */
@Processor(QUEUES.githubWebhook)
export class GithubWebhookProcessor extends QueueProcessor {
  constructor(
    private readonly deliveries: GithubDeliveryRepository,
    private readonly router: GithubEventRouter,
  ) {
    super();
  }

  async process(job: Job<GithubWebhookJob>): Promise<GithubDeliveryResult> {
    const { deliveryId } = job.data;
    const delivery = await this.deliveries.find(deliveryId);
    // Gone, or settled by an earlier job of the same delivery: nothing to do twice.
    if (delivery?.status !== 'PENDING') {
      this.logger.warn(`GitHub delivery ${deliveryId}: ${delivery?.status ?? 'missing'}, skipped`);
      return 'SKIPPED';
    }
    await this.deliveries.countAttempt(deliveryId);

    if (!isHandledGithubEvent(delivery.event, delivery.action)) {
      await this.deliveries.settle(deliveryId, 'IGNORED');
      return 'IGNORED';
    }

    try {
      for (const handler of this.router.handlersFor(delivery.event, delivery.action)) {
        await handler.handle(delivery);
      }
    } catch (error) {
      if (error instanceof GithubDeliveryIgnored) {
        this.logger.debug(`GitHub delivery ${deliveryId} ignored: ${error.message}`);
        await this.deliveries.settle(deliveryId, 'IGNORED');
        return 'IGNORED';
      }
      const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      if (finalAttempt || error instanceof UnrecoverableError) {
        await this.deliveries.fail(
          deliveryId,
          error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        );
      }
      throw error;
    }
    await this.deliveries.settle(deliveryId, 'DONE');
    return 'DONE';
  }
}

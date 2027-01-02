import { Processor } from '@nestjs/bullmq';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import {
  GithubDeliveryRepository,
  type InstallationGate,
  type StoredDelivery,
} from './github-delivery.repository.js';
import type { GithubWebhookJob } from './github-delivery.service.js';
import { GithubEventRouter } from './github-event-router.js';
import {
  GITHUB_EVENT_STEPS,
  GithubDeliveryIgnored,
  isHandledGithubEvent,
  isInstallationEvent,
} from './github-events.js';

/** How long a job waits for a worker that knows its steps. */
const NEWER_WORKER_DELAY_MS = 15_000;
/** How long an event waits for the event that created or resumed its installation. */
const INSTALLATION_DELAY_MS = 5_000;
const PUT_BACKS_PER_WARNING = 20;

/** How a job ended; the job's return value, for logs and tests. */
export type GithubDeliveryResult = 'DONE' | 'IGNORED' | 'SKIPPED';

/**
 * Worker side of `github.webhook` (UL-319, architecture §10): reads the delivery the route stored
 * (UL-318), and
 * - IGNORED: the event or action is not one §8 lists, the installation is suspended, or a handler
 *   threw `GithubDeliveryIgnored`;
 * - DONE: every handler of the event and action succeeded (none yet is fine: they arrive
 *   ticket by ticket);
 * - FAILED: the last of the job's attempts failed (5, exponential pauses, set by the route), or a
 *   handler threw `UnrecoverableError`; the row keeps the error and the attempt count.
 * A job queued by a newer version is put back, without an attempt, until a worker of that version
 * takes it. A failure before the last attempt is thrown back to BullMQ, which retries it. A provider of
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

  async process(job: Job<GithubWebhookJob>, token?: string): Promise<GithubDeliveryResult> {
    const { deliveryId, steps = 0 } = job.data;
    if (steps > GITHUB_EVENT_STEPS) {
      // The first time and then every five minutes: a job nobody takes must not go unseen.
      if ((job.attemptsStarted - 1) % PUT_BACKS_PER_WARNING === 0) {
        this.logger.warn(
          `GitHub delivery ${deliveryId} needs steps ${String(steps)}, this worker has ` +
            `${String(GITHUB_EVENT_STEPS)}: left to a newer worker`,
        );
      }
      await job.moveToDelayed(Date.now() + NEWER_WORKER_DELAY_MS, token);
      throw new DelayedError();
    }
    const delivery = await this.deliveries.find(deliveryId);
    // Gone, or settled by an earlier job of the same delivery: nothing to do twice.
    if (delivery?.status !== 'PENDING') {
      this.logger.warn(`GitHub delivery ${deliveryId}: ${delivery?.status ?? 'missing'}, skipped`);
      return 'SKIPPED';
    }
    const gate = await this.gate(delivery);
    if (gate === 'wait') {
      // That one ends DONE, or FAILED after its attempts, so this does not wait forever.
      await job.moveToDelayed(Date.now() + INSTALLATION_DELAY_MS, token);
      throw new DelayedError();
    }
    // From here on the job needs a worker with these steps: an older one that took its next attempt
    // would settle the delivery without what this attempt had left to do.
    if (steps < GITHUB_EVENT_STEPS) {
      await job.updateData({ ...job.data, steps: GITHUB_EVENT_STEPS });
    }
    await this.deliveries.countAttempt(deliveryId);

    if (gate === 'suspended' || !isHandledGithubEvent(delivery.event, delivery.action)) {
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

  /** Whether the installation of a repository's event is ready for it (UL-1024). */
  private async gate({
    deliveryId,
    event,
    action,
    installationId,
  }: StoredDelivery): Promise<InstallationGate> {
    if (installationId === null || isInstallationEvent(event)) return 'open';
    if (!isHandledGithubEvent(event, action)) return 'open';
    return this.deliveries.installationGate(deliveryId, installationId);
  }
}

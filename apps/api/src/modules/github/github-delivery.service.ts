// Idempotent intake of GitHub webhook deliveries (UL-318, architecture §8 "Webhook"): record the
// delivery, queue it, answer. The route does no other work, so GitHub gets its 2xx well inside
// its 10-second limit; the worker does the rest (UL-319).
//
// Order: the signature is checked first (401 stores nothing), then the row, then the job. A
// crash between the row and the job leaves a PENDING row without a job; GitHub then has no 2xx
// and the delivery shows as failed, and its manual redelivery (same id) queues the job, since a
// PENDING row is queued again. Without one the worker's sweep queues it (UL-1024). The job id is derived from the delivery id, so queueing again
// never creates a second job while the first one is still in Redis.
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';
import { apiError } from '../../core/errors/api-error.js';
import { GithubDeliveryRepository } from './github-delivery.repository.js';
import { GITHUB_EVENT_STEPS, isInstallationEvent } from './github-events.js';

/** What the worker needs to find the delivery: the payload stays in `github_deliveries`. */
export interface GithubWebhookJob {
  deliveryId: string;
  event: string;
  /**
   * `GITHUB_EVENT_STEPS` of the api that queued it, or of a newer worker that has begun it, also when
   * an older api queues it again; absent in jobs from before UL-322.
   */
  steps?: number;
}

export const GITHUB_WEBHOOK_JOB = 'delivery';

/**
 * The BullMQ job id of a delivery. Architecture §10 writes `gh:<deliveryId>`, but BullMQ 6 refuses
 * a custom id with one `:` ("Custom Id cannot contain :"), so the separator is `-`.
 */
export function githubWebhookJobId(deliveryId: string): string {
  return `gh-${deliveryId}`;
}

export interface IncomingDelivery {
  deliveryId: string;
  event: string;
  /** The parsed JSON body. */
  payload: unknown;
}

/**
 * `queued`: new work (202). `ignored`: new, and nothing to do (202). `duplicate`: a delivery already on
 * its way or done (200).
 */
export type DeliveryOutcome = 'queued' | 'ignored' | 'duplicate';

/** Queues the job of a delivery; a no-op while a job with its id is in Redis. */
export async function addDeliveryJob(
  queue: Queue<GithubWebhookJob>,
  { deliveryId, event, steps = 0 }: GithubWebhookJob,
): Promise<void> {
  await queue.add(
    GITHUB_WEBHOOK_JOB,
    { deliveryId, event, steps: Math.max(steps, GITHUB_EVENT_STEPS) },
    {
      jobId: githubWebhookJobId(deliveryId),
      attempts: 5,
      backoff: { type: 'exponential', delay: 5_000 },
    },
  );
}

function payloadAction(payload: unknown): string | null {
  const action = (payload as { action?: unknown } | null)?.action;
  return typeof action === 'string' && action.length <= 64 ? action : null;
}

function payloadInstallationId(payload: unknown): bigint | null {
  return githubIdOrNull((payload as { installation?: { id?: unknown } } | null)?.installation?.id);
}

/** The repository the event is about; null when it is about none, or about an installation. */
function payloadRepositoryId(event: string, payload: unknown): bigint | null {
  if (isInstallationEvent(event)) return null;
  return githubIdOrNull((payload as { repository?: { id?: unknown } } | null)?.repository?.id);
}

function githubIdOrNull(id: unknown): bigint | null {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? BigInt(id) : null;
}

@Injectable()
export class GithubDeliveryService {
  private readonly logger = new Logger(GithubDeliveryService.name);

  constructor(
    private readonly repository: GithubDeliveryRepository,
    @InjectQueue(QUEUES.githubWebhook) private readonly queue: Queue<GithubWebhookJob>,
  ) {}

  async receive(delivery: IncomingDelivery): Promise<DeliveryOutcome> {
    const { deliveryId, event, payload } = delivery;
    const repoId = payloadRepositoryId(event, payload);
    // What happens in a repository nobody connected is not ours to keep: the row alone is (UL-1024).
    const ignored = repoId !== null && !(await this.repository.isConnected(repoId));
    const isNew = await this.repository.insertIfNew({
      deliveryId,
      event,
      action: payloadAction(payload),
      installationId: payloadInstallationId(payload),
      payload: ignored ? {} : (payload as object),
      ignored,
    });
    if (isNew && ignored) return 'ignored';
    if (isNew) {
      await this.enqueue(delivery);
      return 'queued';
    }

    const status = await this.repository.status(deliveryId);
    // Done already, or removed meanwhile: nothing to repeat.
    if (status === null || status === 'DONE' || status === 'IGNORED') return 'duplicate';

    // A manual redelivery of a delivery the worker gave up on: process it again rather than drop
    // it as a duplicate. The guarded update keeps two concurrent redeliveries to one reset.
    if (status === 'FAILED' && (await this.repository.reopenFailed(deliveryId))) {
      await this.enqueue(delivery, true);
      return 'queued';
    }
    // PENDING: queued already, or the job was lost before it reached Redis, or Redis failed after
    // the reset above. Adding it with the same id is a no-op in the first case and the repair in
    // the others, once a job that has ended is out of the way.
    await this.enqueue(delivery, true);
    return 'duplicate';
  }

  private async enqueue(
    { deliveryId, event }: IncomingDelivery,
    redelivered = false,
  ): Promise<void> {
    try {
      const needed = redelivered ? await this.removeEndedJob(deliveryId) : 0;
      await addDeliveryJob(this.queue, { deliveryId, event, steps: needed });
    } catch (error) {
      // Redis unreachable: no 2xx, so GitHub records the delivery as failed and it can be
      // redelivered; the PENDING row makes that redelivery queue it. GitHub does not retry by
      // itself (architecture §8).
      this.logger.error(
        `GitHub delivery ${deliveryId} was stored but not queued: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw apiError(503, 'service.unavailable', { message: 'Webhook queue is unavailable' });
    }
  }

  /**
   * A job that has ended keeps its id in Redis, a failed one for 14 days, and would block a new one.
   * A completed one is there when the row was set to FAILED by hand (README, "Deploys").
   * A job that waits or runs is left alone. Returns the steps the removed job needed: after a rollback
   * they can be more than this api knows, and an older worker must not settle the delivery (UL-328).
   */
  private async removeEndedJob(deliveryId: string): Promise<number> {
    const job = await this.queue.getJob(githubWebhookJobId(deliveryId));
    if (!job || !((await job.isFailed()) || (await job.isCompleted()))) return 0;
    await job.remove();
    return job.data.steps ?? 0;
  }
}

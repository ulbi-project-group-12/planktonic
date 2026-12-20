import { InjectQueue, Processor } from '@nestjs/bullmq';
import type { OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { QUEUES } from '../../../core/queue/queue-names.js';
import { QueueProcessor } from '../../../core/queue/queue-processor.js';
import { KEEP_EXPIRED_LINK_MS } from './expired-links.policy.js';
import { ExpiredLinksRepository } from './expired-links.repository.js';

/** The repeatable job; the only one of this queue. */
export const SWEEP_EXPIRED_LINKS_JOB = 'sweep';
export const SWEEP_EXPIRED_LINKS_SCHEDULER_ID = 'expired-links-sweep';
export const SWEEP_EXPIRED_LINKS_EVERY_MS = 60 * 60_000;
/** Most rows one statement deletes. */
export const SWEEP_EXPIRED_LINKS_BATCH = 1_000;

export interface ExpiredLinksSweepResult {
  outcome: 'swept';
  passwordResets: number;
  signInLinks: number;
}

/**
 * Deletes password reset tokens and sign-in links that expired more than KEEP_EXPIRED_LINK_MS ago
 * (UL-811). Their rows hold an IP address and a user agent, and otherwise only the next request of
 * the same user removes them, which may never come. A repeated run finds nothing and does nothing.
 *
 * A provider of `WorkerModule` only.
 */
@Processor(QUEUES.expiredLinksSweep)
export class ExpiredLinksSweepProcessor extends QueueProcessor implements OnApplicationBootstrap {
  constructor(
    private readonly links: ExpiredLinksRepository,
    @InjectQueue(QUEUES.expiredLinksSweep) private readonly queue: Queue,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    // Not awaited: while Redis is unreachable the worker's connection waits for it, and startup
    // must not wait with it.
    this.queue
      .upsertJobScheduler(
        SWEEP_EXPIRED_LINKS_SCHEDULER_ID,
        { every: SWEEP_EXPIRED_LINKS_EVERY_MS },
        { name: SWEEP_EXPIRED_LINKS_JOB },
      )
      .catch((error: unknown) => {
        this.logger.error(
          `Could not schedule the expired links sweep: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  async process(): Promise<ExpiredLinksSweepResult> {
    const before = new Date(Date.now() - KEEP_EXPIRED_LINK_MS);
    return {
      outcome: 'swept',
      passwordResets: await this.deleteAll((limit) =>
        this.links.deletePasswordResets(before, limit),
      ),
      signInLinks: await this.deleteAll((limit) => this.links.deleteSignInLinks(before, limit)),
    };
  }

  /** Batch after batch until one comes back short. */
  private async deleteAll(deleteBatch: (limit: number) => Promise<number>): Promise<number> {
    let total = 0;
    for (;;) {
      const deleted = await deleteBatch(SWEEP_EXPIRED_LINKS_BATCH);
      total += deleted;
      if (deleted < SWEEP_EXPIRED_LINKS_BATCH) return total;
    }
  }
}

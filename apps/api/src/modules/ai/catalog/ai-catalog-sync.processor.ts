import { InjectQueue, Processor } from '@nestjs/bullmq';
import type { OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { QUEUES } from '../../../core/queue/queue-names.js';
import { QueueProcessor } from '../../../core/queue/queue-processor.js';
import { AiCatalogClient } from './ai-catalog.client.js';
import { AiCatalogRepository, type CatalogSyncCounts } from './ai-catalog.repository.js';

/** The only job of this queue; the admin's "refresh" (UL-549) adds the same one, without data. */
export const AI_CATALOG_SYNC_JOB = 'sync';
export const AI_CATALOG_SYNC_SCHEDULER_ID = 'ai-catalog-sync';
export const AI_CATALOG_SYNC_EVERY_MS = 6 * 60 * 60_000;

export type AiCatalogSyncResult =
  | { outcome: 'skipped' | 'outdated' }
  | ({ outcome: 'synced'; skippedItems: number } & CatalogSyncCounts);

/**
 * Brings `ai_models` in line with the provider's catalog (UL-547): new free models arrive switched
 * off; a model that left the catalog, is about to expire or costs money now is switched off. An
 * answer that is broken or incomplete fails the job and changes nothing; the next scheduled run is
 * the retry. Without OpenRouter as the configured provider it does nothing.
 *
 * A provider of `WorkerModule` only.
 */
@Processor(QUEUES.aiCatalogSync)
export class AiCatalogSyncProcessor extends QueueProcessor implements OnApplicationBootstrap {
  constructor(
    private readonly client: AiCatalogClient,
    private readonly models: AiCatalogRepository,
    @InjectQueue(QUEUES.aiCatalogSync) private readonly queue: Queue,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    // Not awaited: while Redis is unreachable the worker's connection waits for it, and startup
    // must not wait with it.
    this.queue
      .upsertJobScheduler(
        AI_CATALOG_SYNC_SCHEDULER_ID,
        { every: AI_CATALOG_SYNC_EVERY_MS },
        { name: AI_CATALOG_SYNC_JOB },
      )
      .catch((error: unknown) => {
        this.logger.error(
          `Could not schedule the model catalog sync: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  async process(): Promise<AiCatalogSyncResult> {
    // The whole answer is read and checked before the transaction starts.
    const requestedAt = new Date();
    const catalog = await this.client.fetchCatalog();
    if (!catalog) return { outcome: 'skipped' };
    const { skippedItems } = catalog;
    const counts = await this.models.sync(catalog, requestedAt);
    if (!counts) {
      this.logger.log('A newer model catalog is already applied: this one was dropped');
      return { outcome: 'outdated' };
    }
    const { inserted, updated, disabled, heldMissing } = counts;
    this.logger.log(
      `Model catalog synced: ${String(inserted)} new, ${String(updated)} refreshed, ` +
        `${String(disabled)} switched off, ${String(skippedItems)} items skipped`,
    );
    if (heldMissing > 0) {
      this.logger.warn(
        `${String(heldMissing)} known models are not in the catalog, but the list may be ` +
          'incomplete: they were left as they are',
      );
    }
    return { outcome: 'synced', skippedItems, ...counts };
  }
}

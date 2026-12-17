import { InjectQueue, Processor } from '@nestjs/bullmq';
import type { OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { StorageService } from '../../core/storage/storage.service.js';
import { uploadKeyOf } from './files.service.js';
import { FilesRepository } from './files.repository.js';
import { isImage, PREVIEW_VARIANTS, type PreviewVariant, previewKeyOf } from './image-previews.js';

/** The repeatable job; the only one of this queue. */
export const SWEEP_FILES_JOB = 'sweep';
export const SWEEP_FILES_SCHEDULER_ID = 'files-sweep';
/** Once an hour is enough: orphaned files cost storage, not correctness. */
export const SWEEP_FILES_EVERY_MS = 60 * 60_000;
/** Most orphans one sweep reaps; the next hour takes the rest. */
export const SWEEP_FILES_BATCH = 100;
/**
 * A file without an attachment older than this can never become visible again the honest way.
 * A week, not a day: the web keeps an unconfirmed send with its `attachmentIds` in IndexedDB
 * until the server takes it (UL-194), so a laptop closed over a weekend still sends its files.
 * A send retried later than that loses its message to `message.attachment_invalid`.
 */
export const FILE_ORPHAN_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export interface FileSweepResult {
  outcome: 'swept';
  reaped: number;
}

/**
 * `files.sweep` (UL-766): reaps files that no attachment owns and that are older than
 * FILE_ORPHAN_MAX_AGE_MS — completed but never sent, detached from their message or task, or
 * never completed at all. Without it their objects stayed in the bucket for good: the lifecycle
 * rule covers only the `uploads/` prefix, while `complete` copies the bytes out of it.
 *
 * Per file the row goes first and the objects after, and never the other way round. The row's
 * DELETE runs under the file row's lock, after a fresh check for an attachment
 * (`FilesRepository.deleteIfOrphaned`), so a file attached since the read survives untouched; a file whose row is gone can no longer be attached, so no
 * attachment can ever point at bytes the sweep removed. A storage failure after the row is gone
 * leaks the object — invisible waste, logged — where the reverse order would corrupt a visible
 * attachment. One file's failure never stops the batch.
 *
 * What the sweep cannot see: the copy of a `complete` attempt that never returned holds a key of
 * its own that no row ever recorded (files.service.ts), so it stays in the bucket. Repeatable by
 * construction: a repeated run finds no rows and does nothing.
 *
 * A provider of `WorkerModule` only.
 */
@Processor(QUEUES.filesSweep)
export class FileSweepProcessor extends QueueProcessor implements OnApplicationBootstrap {
  constructor(
    private readonly files: FilesRepository,
    private readonly storage: StorageService,
    @InjectQueue(QUEUES.filesSweep) private readonly queue: Queue,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    // Not awaited: while Redis is unreachable the worker's connection waits for it, and startup
    // must not wait with it.
    this.queue
      .upsertJobScheduler(
        SWEEP_FILES_SCHEDULER_ID,
        { every: SWEEP_FILES_EVERY_MS },
        { name: SWEEP_FILES_JOB },
      )
      .catch((error: unknown) => {
        this.logger.error(
          `Could not schedule the files sweep: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  async process(): Promise<FileSweepResult> {
    const olderThan = new Date(Date.now() - FILE_ORPHAN_MAX_AGE_MS);
    const orphans = await this.files.findOrphaned(olderThan, SWEEP_FILES_BATCH);
    let reaped = 0;
    for (const orphan of orphans) {
      try {
        // The key of the row as it was deleted, not as it was read: a `complete` in between
        // settles a new one.
        const deleted = await this.files.deleteIfOrphaned(orphan.id, olderThan);
        if (deleted !== null) {
          await this.removeObjects(deleted.storageKey, deleted.mime);
          reaped += 1;
        }
      } catch (error) {
        this.logger.warn(
          `Orphaned file ${orphan.id} not reaped: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return { outcome: 'swept', reaped };
  }

  /**
   * The final object, the upload object a never completed file still has under `uploads/`, and
   * an image's previews. S3 deletion succeeds for a key that is already gone, so only a real
   * storage failure rejects — the batch loop logs it and the object leaks, the documented price
   * of deleting the row first.
   */
  private async removeObjects(storageKey: string, mime: string): Promise<void> {
    const keys = [storageKey, uploadKeyOf(storageKey)];
    if (isImage(mime)) {
      keys.push(
        ...(Object.keys(PREVIEW_VARIANTS) as PreviewVariant[]).map((variant) =>
          previewKeyOf(storageKey, variant),
        ),
      );
    }
    await Promise.all(keys.map((key) => this.storage.remove(key)));
  }
}

import { Processor } from '@nestjs/bullmq';
import { FILE_READY_EVENT } from '@app/contracts';
import { type Job, UnrecoverableError } from 'bullmq';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { StorageService } from '../../core/storage/storage.service.js';
import { type FileRow, FilesRepository } from './files.repository.js';
import {
  ImageRejectedError,
  isImage,
  PREVIEW_CONTENT_TYPE,
  PREVIEW_VARIANTS,
  type PreviewVariant,
  previewKeyOf,
  renderPreviews,
} from './image-previews.js';

export interface FilePreviewJob {
  fileId: string;
}

export type FilePreviewResult =
  | { outcome: 'ready'; width: number; height: number }
  | { outcome: 'rejected' }
  | { outcome: 'skipped'; reason: string };

/**
 * `files.process` (UL-266): previews and dimensions of an image after `complete`. The job comes
 * from the outbox (`file.uploaded`), so it is delivered at least once, and BullMQ may run it again
 * after a stalled worker (UL-255). Every step is safe to repeat: the preview keys depend only on
 * the file and are overwritten with the same result, and the status changes only from a completed
 * PENDING row, so a second run finds the file READY and does nothing.
 *
 * - An image sharp cannot decode, one over the pixel limit, or one of another format than
 *   `complete` detected is set REJECTED and the job fails
 *   without retries (UnrecoverableError).
 * - Anything else (S3 or Postgres unavailable) throws: BullMQ retries (3 attempts, backoff). After
 *   the last one the file stays PENDING and the job stays in the failed set for 14 days, where it
 *   can be retried by hand.
 *
 * Once READY or REJECTED is stored, `file:ready` goes to the readers of the image's message
 * (UL-268); a repeated job sends it again.
 *
 * A provider of `WorkerModule` only.
 */
@Processor(QUEUES.filesProcess)
export class FilePreviewProcessor extends QueueProcessor {
  constructor(
    private readonly files: FilesRepository,
    private readonly storage: StorageService,
    private readonly realtime: RealtimePublisher,
  ) {
    super();
  }

  async process(job: Job<FilePreviewJob, FilePreviewResult>): Promise<FilePreviewResult> {
    const file = await this.files.findById(job.data.fileId);
    if (!file) return { outcome: 'skipped', reason: 'no such file' };
    if (!isImage(file.mime)) return { outcome: 'skipped', reason: 'not an image' };
    if (file.status !== 'PENDING') {
      // A repeated job (the worker stopped between the commit and the event, UL-255): announce
      // the result again, so a lost event costs one retry, not a reload. The client patch is
      // idempotent.
      await this.announce(file);
      return { outcome: 'skipped', reason: `already ${file.status}` };
    }

    const original = await this.storage.read(file.storageKey);
    let rendered;
    try {
      rendered = await renderPreviews(original, file.mime);
    } catch (error) {
      if (!(error instanceof ImageRejectedError)) throw error;
      if (await this.files.rejectImage(file.id)) {
        await this.announce({ ...file, status: 'REJECTED' });
      }
      this.logger.warn(`File ${file.id}: ${error.message}`);
      throw new UnrecoverableError(error.message);
    }

    // A run whose file the sweep (UL-766) deleted while the previews rendered may write them after
    // the sweep removed the objects, and nothing would ever remove them again: such a run removes
    // what it wrote, whether its writes failed halfway or `markImageReady` found no row.
    let ready: boolean;
    try {
      for (const [variant, body] of Object.entries(rendered.files) as [PreviewVariant, Buffer][]) {
        await this.storage.write(
          previewKeyOf(file.storageKey, variant),
          body,
          PREVIEW_CONTENT_TYPE,
        );
      }
      ready = await this.files.markImageReady(file.id, rendered.width, rendered.height);
    } catch (error) {
      if (await this.sweptMeanwhile(file)) return { outcome: 'skipped', reason: 'no such file' };
      throw error;
    }
    if (!ready) {
      if (await this.sweptMeanwhile(file)) return { outcome: 'skipped', reason: 'no such file' };
      // A duplicate run of this job settled the file first and announced it.
      return { outcome: 'skipped', reason: 'settled by another run' };
    }
    await this.announce({
      ...file,
      status: 'READY',
      width: rendered.width,
      height: rendered.height,
    });
    return { outcome: 'ready', width: rendered.width, height: rendered.height };
  }

  /**
   * Whether the row is gone; if so, the previews of this run are removed. Best effort: a failure
   * leaks them, which a retry could not fix (it finds no row).
   */
  private async sweptMeanwhile(file: FileRow): Promise<boolean> {
    if ((await this.files.findById(file.id)) !== null) return false;
    await Promise.all(
      (Object.keys(PREVIEW_VARIANTS) as PreviewVariant[]).map((variant) =>
        this.storage.remove(previewKeyOf(file.storageKey, variant)).catch((error: unknown) => {
          this.logger.warn(
            `Preview ${variant} of swept file ${file.id} not removed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }),
      ),
    );
    return true;
  }

  /**
   * `file:ready` to the readers of the message the image is attached to (UL-268), after its status
   * is committed: READY with the size, or REJECTED. Not attached yet: nobody to tell, the message
   * will carry the status when it is sent. A file `complete` itself rejected never had a job, so a
   * REJECTED file here was rejected by the worker. The event is at most once and only a hint, so a
   * failure to send it never fails the job: the status is stored, and a client that missed it gets
   * it on its next read.
   */
  private async announce(file: FileRow): Promise<void> {
    try {
      let settled: { status: 'READY'; width: number; height: number } | { status: 'REJECTED' };
      if (file.status === 'READY' && file.width !== null && file.height !== null) {
        settled = { status: 'READY', width: file.width, height: file.height };
      } else if (file.status === 'REJECTED' && file.completedAt !== null) {
        settled = { status: 'REJECTED' };
      } else {
        return;
      }
      const target = await this.files.findLiveMessageOf(file.id);
      if (target === null) return;
      await this.realtime.publishToChannel(target.channelId, FILE_READY_EVENT, {
        channelId: target.channelId,
        messageId: target.messageId,
        fileId: file.id,
        ...settled,
      });
    } catch (error) {
      this.logger.warn(
        `File ${file.id}: file:ready not sent: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

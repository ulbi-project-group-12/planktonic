import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AI_PRIORITY } from '../ai-priority.js';
import { AiChunkRepository, channelSource, isIndexed } from './ai-chunk.repository.js';
import {
  type AiIndexCounts,
  type AiIndexJobHandler,
  AiIndexNothingStoredError,
  type AiIndexResult,
  type AiIndexRun,
} from './ai-index-job.js';
import { AI_WINDOW_STEP, windowEnd, windowSeqs } from './channel-windows.js';
import {
  AI_INDEX_SLICE_MS,
  countsText,
  indexBasis,
  SourceIndexer,
  WindowProgress,
  WindowState,
} from './source-indexer.js';

/** Windows read at a time. */
export const AI_INDEX_PAGE_WINDOWS = 50;

const JobData = WindowState.extend({
  channelId: z.uuid(),
  /** The first window not done yet: a `seq`, so a string. Belongs to `basis` as well. */
  cursor: z.string().regex(/^\d+$/).optional(),
  /** The last `seq` of the channel when the windows before `cursor` were read. */
  upTo: z.string().regex(/^\d+$/).optional(),
});

/**
 * Indexes one channel (UL-387), a page of windows at a time. The table is the progress: a window
 * whose hash is stored needs no call, so a run after a crash, a closed gate or a second command
 * continues instead of starting over. The work on the windows is in {@link SourceIndexer}.
 *
 * When some texts were left out the job ends `PARTIAL`, and the next command tries them again. When
 * nothing of the channel is in the index, it fails.
 *
 * Private channels are indexed like public ones, archived ones too; the search checks the reader.
 * Direct and group conversations are not (the lead's decision, 2026-12-22), and neither is their
 * text that somebody forwarded to a channel (`readIndexedMessages`). Threads are not in
 * the windows, and this job does not build them (UL-390).
 */
@Injectable()
export class ChannelIndexHandler implements AiIndexJobHandler {
  readonly job = OUTBOX_EVENTS['ai.index.channel'].job;
  private readonly logger = new Logger(ChannelIndexHandler.name);
  private readonly indexer: SourceIndexer;

  constructor(
    private readonly chunks: AiChunkRepository,
    private readonly embedder: AiEmbedder,
  ) {
    this.indexer = new SourceIndexer(chunks, embedder);
  }

  async run({
    data,
    save: saveData,
    confirmSend,
    confirmSendNow,
  }: AiIndexRun): Promise<AiIndexResult> {
    const job = JobData.parse(data);
    const { channelId } = job;
    const { model } = this.embedder;
    if (model === null) return { outcome: 'DISABLED' };
    // A place in the channel says that the windows before it hold vectors of its basis. After a
    // change of the model or the text version the job starts from the beginning.
    const saved: Partial<z.infer<typeof JobData>> = job.basis === indexBasis(model) ? job : {};
    const progress = new WindowProgress(model, job);
    const { counts } = progress;
    const end = (outcome: AiIndexResult['outcome'], upToSeq?: string): AiIndexResult => {
      const reach = upToSeq === undefined ? '' : `upToSeq=${upToSeq} `;
      this.logger.log(`channel ${channelId}: ${outcome} ${reach}${countsText(counts)}`);
      return { outcome, counts, ...(upToSeq === undefined ? {} : { upToSeq }) };
    };

    const deadline = Date.now() + AI_INDEX_SLICE_MS;
    let from = BigInt(saved.cursor ?? '1');
    let upTo = BigInt(saved.upTo ?? '0');
    const save = () =>
      saveData({
        channelId,
        cursor: String(from),
        ...(upTo > 0n ? { upTo: String(upTo) } : {}),
        ...progress.data(),
      });
    for (;;) {
      const channel = await this.chunks.findChannel(channelId);
      if (!isIndexed(channel)) return end('SKIPPED');
      const windows = windowSeqs(channel.lastSeq, from, AI_INDEX_PAGE_WINDOWS);
      const last = windows.at(-1);
      if (last === undefined) {
        return end(await this.finalOutcome(channelId, model, counts), String(upTo));
      }
      // The window before was not full when it was read. With the next one open it is: it is read
      // again, as its new messages may be in no other window.
      const before = from - BigInt(AI_WINDOW_STEP);
      if (before > 0n && windowEnd(before) > upTo) {
        windows.unshift(before);
        progress.readAgain();
      }

      const outcome = await this.indexer.index({
        source: channelSource(channelId),
        model,
        windows,
        priority: AI_PRIORITY.BULK,
        confirmSend,
        confirmSendNow,
        deadline,
        progress,
        save,
      });
      if (outcome !== 'DONE') return end(outcome);

      from = last + BigInt(AI_WINDOW_STEP);
      upTo = channel.lastSeq;
      progress.next(windowEnd(last) > upTo ? last : undefined);
      await save();
      if (Date.now() >= deadline) return end('PAUSED');
    }
  }

  /**
   * `DONE` promises that the index has every message up to `upToSeq`, and only vectors of this model,
   * as of now: a worker that still runs with another model can write a row later. No check here can
   * stop it, since nothing in the database says which of two workers is the newer one.
   */
  private async finalOutcome(
    channelId: string,
    model: string,
    { refused, unsettled }: AiIndexCounts,
  ): Promise<'DONE' | 'PARTIAL'> {
    const models = await this.chunks.storedModels(channelId);
    // Not one text of a few: the model name or the provider is wrong.
    if (refused > 0 && !models.includes(model)) {
      throw new AiIndexNothingStoredError(channelId, refused);
    }
    if (refused > 0 || unsettled > 0) return 'PARTIAL';
    if (models.every((name) => name === model)) return 'DONE';
    // Only a worker that still runs with the old model can have written them behind this job. To
    // start over here would have the two overwrite each other for ever.
    this.logger.warn(
      `channel ${channelId}: the index has rows of another model, written by another worker meanwhile; run the command again`,
    );
    return 'PARTIAL';
  }
}

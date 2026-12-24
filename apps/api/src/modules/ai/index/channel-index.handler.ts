import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AI_PRIORITY } from '../ai-priority.js';
import { AiChunkRepository } from './ai-chunk.repository.js';
import {
  type AiIndexCounts,
  type AiIndexJobHandler,
  AiIndexNothingStoredError,
  type AiIndexResult,
  type AiIndexRun,
} from './ai-index-job.js';
import {
  AI_INDEX_SLICE_MS,
  ChannelWindowIndexer,
  countsText,
  indexBasis,
  isIndexed,
  WindowProgress,
  WindowState,
} from './channel-window-indexer.js';
import { AI_WINDOW_STEP, windowSeqs } from './channel-windows.js';

/** Windows read at a time. */
export const AI_INDEX_PAGE_WINDOWS = 50;

const JobData = WindowState.extend({
  channelId: z.uuid(),
  /** The first window not done yet: a `seq`, so a string. Belongs to `basis` as well. */
  cursor: z.string().regex(/^\d+$/).optional(),
});

/**
 * Indexes one channel (UL-387), a page of windows at a time. The table is the progress: a window
 * whose hash is stored needs no call, so a run after a crash, a closed gate or a second command
 * continues instead of starting over. The work on the windows is in {@link ChannelWindowIndexer}.
 *
 * When some texts were left out the job ends `PARTIAL`, and the next command tries them again. When
 * nothing of the channel is in the index, it fails.
 *
 * Private channels are indexed like public ones, archived ones too; the search checks the reader.
 * Direct and group conversations are not (the lead's decision, 2026-12-22), and neither is their
 * text that somebody forwarded to a channel (`readWindowMessages`).
 */
@Injectable()
export class ChannelIndexHandler implements AiIndexJobHandler {
  readonly job = OUTBOX_EVENTS['ai.index.channel'].job;
  private readonly logger = new Logger(ChannelIndexHandler.name);
  private readonly indexer: ChannelWindowIndexer;

  constructor(
    private readonly chunks: AiChunkRepository,
    private readonly embedder: AiEmbedder,
  ) {
    this.indexer = new ChannelWindowIndexer(chunks, embedder);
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
    const progress = new WindowProgress(model, job);
    const { counts } = progress;
    const end = (outcome: AiIndexResult['outcome']): AiIndexResult => {
      this.logger.log(`channel ${channelId}: ${outcome} ${countsText(counts)}`);
      return { outcome, counts };
    };

    const deadline = Date.now() + AI_INDEX_SLICE_MS;
    // A place in the channel says that the windows before it hold vectors of its basis.
    let from = BigInt((job.basis === indexBasis(model) ? job.cursor : undefined) ?? '1');
    const save = () => saveData({ channelId, cursor: String(from), ...progress.data() });
    for (;;) {
      const channel = await this.chunks.findChannel(channelId);
      if (!isIndexed(channel)) return end('SKIPPED');
      const windows = windowSeqs(channel.lastSeq, from, AI_INDEX_PAGE_WINDOWS);
      const last = windows.at(-1);
      if (last === undefined) return end(await this.finalOutcome(channelId, model, counts));

      const outcome = await this.indexer.index({
        channelId,
        channelName: channel.name,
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
      progress.next();
      await save();
      if (Date.now() >= deadline) return end('PAUSED');
    }
  }

  /** `DONE` promises that nothing was left out, and that every row is of this model. */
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

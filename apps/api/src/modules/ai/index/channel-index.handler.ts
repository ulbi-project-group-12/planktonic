import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AI_PRIORITY } from '../ai-priority.js';
import { AiChunkRepository } from './ai-chunk.repository.js';
import type { AiIndexJobHandler, AiIndexResult, AiIndexRun } from './ai-index-job.js';
import { ChannelWindowIndexer, countsText, isIndexed, noCounts } from './channel-window-indexer.js';
import { AI_WINDOW_STEP, windowSeqs } from './channel-windows.js';

/** Windows read at a time. */
export const AI_INDEX_PAGE_WINDOWS = 50;

/** A long channel gives its slot back after this long, so other jobs and a deploy get their turn. */
export const AI_INDEX_SLICE_MS = 20_000;

const JobData = z.object({
  channelId: z.uuid(),
  /** The first window not done yet: a `seq`, so a string. */
  cursor: z.string().regex(/^\d+$/).optional(),
});

/**
 * Indexes one channel (UL-387): cuts it into windows, embeds the ones whose text is new and stores
 * them. The table is the progress: a window whose hash is stored needs no call, so a run after a
 * crash, a closed gate or a second command continues instead of starting over.
 *
 * Private channels are indexed like public ones, archived ones too; the search checks the reader.
 * Direct and group conversations are not (the lead's decision, 2026-12-22).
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

  async run({ data, save, enabled }: AiIndexRun): Promise<AiIndexResult> {
    const { channelId, cursor } = JobData.parse(data);
    const { model } = this.embedder;
    const counts = noCounts();
    const end = (outcome: AiIndexResult['outcome']): AiIndexResult => {
      this.logger.log(`channel ${channelId}: ${outcome} ${countsText(counts)}`);
      return { outcome, counts };
    };
    if (model === null || !enabled()) return end('DISABLED');

    const deadline = Date.now() + AI_INDEX_SLICE_MS;
    let from = BigInt(cursor ?? '1');
    for (;;) {
      const channel = await this.chunks.findChannel(channelId);
      if (!isIndexed(channel)) return end('SKIPPED');
      const windows = windowSeqs(channel.lastSeq, from, AI_INDEX_PAGE_WINDOWS);
      const last = windows.at(-1);
      if (last === undefined) return end('DONE');

      const outcome = await this.indexer.index(
        {
          channelId,
          channelName: channel.name,
          model,
          windows,
          priority: AI_PRIORITY.BULK,
          enabled,
          deadline,
        },
        counts,
      );
      if (outcome !== 'DONE') return end(outcome);

      from = last + BigInt(AI_WINDOW_STEP);
      await save({ channelId, cursor: String(from) });
      if (Date.now() >= deadline) return end('PAUSED');
    }
  }
}

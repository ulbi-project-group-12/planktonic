import { Injectable, Logger } from '@nestjs/common';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AI_PRIORITY } from '../ai-priority.js';
import { AiChunkRepository } from './ai-chunk.repository.js';
import type { AiIndexJobHandler, AiIndexResult, AiIndexRun } from './ai-index-job.js';
import { ChannelWindowIndexer, countsText, isIndexed, noCounts } from './channel-window-indexer.js';
import { windowsOfSeq } from './channel-windows.js';

const EVENT = OUTBOX_EVENTS['ai.index.windows'];

/**
 * Builds the one or two windows of a changed message again (UL-389). The job names the message's
 * place, never its text: the windows are read as they are when it runs, so jobs may repeat, run
 * late or in any order.
 */
@Injectable()
export class ChannelWindowsHandler implements AiIndexJobHandler {
  readonly job = EVENT.job;
  private readonly logger = new Logger(ChannelWindowsHandler.name);
  private readonly indexer: ChannelWindowIndexer;

  constructor(
    private readonly chunks: AiChunkRepository,
    private readonly embedder: AiEmbedder,
  ) {
    this.indexer = new ChannelWindowIndexer(chunks, embedder);
  }

  async run({ data, enabled }: AiIndexRun): Promise<AiIndexResult> {
    const { channelId, seq } = EVENT.payload.parse(data);
    const { model } = this.embedder;
    if (model === null || !enabled()) return { outcome: 'DISABLED' };
    const channel = await this.chunks.findChannel(channelId);
    if (!isIndexed(channel)) return { outcome: 'SKIPPED' };

    const counts = noCounts();
    const outcome = await this.indexer.index(
      {
        channelId,
        channelName: channel.name,
        model,
        windows: windowsOfSeq(BigInt(seq), channel.lastSeq),
        priority: AI_PRIORITY.BACKGROUND,
        enabled,
      },
      counts,
    );
    // One line per edit and deletion of the whole product: not at the normal level.
    this.logger.debug(`channel ${channelId} seq ${seq}: ${outcome} ${countsText(counts)}`);
    return { outcome, counts };
  }
}

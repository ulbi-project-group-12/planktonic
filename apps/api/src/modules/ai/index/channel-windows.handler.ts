import { Injectable, Logger } from '@nestjs/common';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AI_PRIORITY } from '../ai-priority.js';
import { AiChunkRepository } from './ai-chunk.repository.js';
import {
  type AiIndexJobHandler,
  type AiIndexResult,
  type AiIndexRun,
  AiIndexUnsettledError,
} from './ai-index-job.js';
import {
  AI_INDEX_SLICE_MS,
  ChannelWindowIndexer,
  countsText,
  isIndexed,
  WindowProgress,
  WindowState,
} from './channel-window-indexer.js';
import { windowsOfSeq } from './channel-windows.js';

const EVENT = OUTBOX_EVENTS['ai.index.windows'];

/** The event names the message's place; a job that had to wait also remembers its windows. */
const JobData = EVENT.payload.extend(WindowState.shape);

/**
 * Builds the one or two windows of a new (UL-388) or changed (UL-389) message again. The job names
 * the message's place, never its text: the windows are read as they are when it runs, so jobs may
 * repeat, run late or in any order.
 *
 * While a job waits, the events of its block are dropped (`OUTBOX_EVENTS`), so it must not end with
 * a text left out because it kept changing: it fails instead, and its next attempt starts anew.
 *
 * It says nothing about the rest of the channel, which may not be indexed at all: a text that was
 * left out ends it `PARTIAL`, also when the channel has no other row.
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

  async run({ data, save, confirmSend, confirmSendNow }: AiIndexRun): Promise<AiIndexResult> {
    const job = JobData.parse(data);
    const { channelId, seq } = job;
    const { model } = this.embedder;
    if (model === null) return { outcome: 'DISABLED' };
    const channel = await this.chunks.findChannel(channelId);
    if (!isIndexed(channel)) return { outcome: 'SKIPPED' };

    const progress = new WindowProgress(model, job);
    const { counts } = progress;
    // `seq` again every time: without it the job could not go on after a delay.
    const saveProgress = () => save({ channelId, seq, ...progress.data() });
    const tried = await this.indexer.index({
      channelId,
      channelName: channel.name,
      model,
      windows: windowsOfSeq(BigInt(seq), channel.lastSeq),
      priority: AI_PRIORITY.BACKGROUND,
      confirmSend,
      confirmSendNow,
      deadline: Date.now() + AI_INDEX_SLICE_MS,
      progress,
      save: saveProgress,
    });
    if (tried === 'DONE' && counts.unsettled > 0) {
      const error = new AiIndexUnsettledError(channelId, seq, counts.unsettled);
      progress.forgetTries();
      await saveProgress();
      throw error;
    }
    const outcome = tried === 'DONE' && counts.refused > 0 ? 'PARTIAL' : tried;
    // One line per change of the whole product: not at the normal level.
    this.logger.debug(`channel ${channelId} seq ${seq}: ${outcome} ${countsText(counts)}`);
    return { outcome, counts };
  }
}

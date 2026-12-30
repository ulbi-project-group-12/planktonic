import { Injectable } from '@nestjs/common';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AiChunkRepository, threadSource } from './ai-chunk.repository.js';
import type { AiIndexJobHandler, AiIndexResult, AiIndexRun } from './ai-index-job.js';
import { SourceIndexer, WindowState } from './source-indexer.js';
import { threadBlocks } from './thread-chunks.js';

const EVENT = OUTBOX_EVENTS['ai.index.thread'];

/** The event names the reply's place; a job that had to wait also remembers its blocks. */
const JobData = EVENT.payload.extend(WindowState.shape);

/**
 * Builds the blocks of a thread around a new, edited or deleted reply again (UL-390), or those that
 * hold its root (`threadBlocks`). As `ChannelWindowsHandler`: the job names a place, never a text,
 * and may repeat, run late or in any order.
 */
@Injectable()
export class ThreadIndexHandler implements AiIndexJobHandler {
  readonly job = EVENT.job;
  private readonly indexer: SourceIndexer;

  constructor(
    private readonly chunks: AiChunkRepository,
    private readonly embedder: AiEmbedder,
  ) {
    this.indexer = new SourceIndexer(chunks, embedder);
  }

  async run(run: AiIndexRun): Promise<AiIndexResult> {
    const { channelId, rootId, threadSeq, ...state } = JobData.parse(run.data);
    const { model } = this.embedder;
    if (model === null) return { outcome: 'DISABLED' };
    const thread = await this.chunks.findThread(channelId, rootId);
    if (thread === null) return { outcome: 'SKIPPED' };
    return this.indexer.indexChange(run, {
      source: threadSource(channelId, rootId),
      model,
      windows: threadBlocks(BigInt(threadSeq), BigInt(thread.replyCount)),
      names: { channelId, rootId, threadSeq },
      state,
    });
  }
}

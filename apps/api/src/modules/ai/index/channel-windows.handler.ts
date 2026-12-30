import { Injectable } from '@nestjs/common';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AiChunkRepository, channelSource, isIndexed } from './ai-chunk.repository.js';
import type { AiIndexJobHandler, AiIndexResult, AiIndexRun } from './ai-index-job.js';
import { windowsOfSeq } from './channel-windows.js';
import { SourceIndexer, WindowState } from './source-indexer.js';

const EVENT = OUTBOX_EVENTS['ai.index.windows'];

/** The event names the message's place; a job that had to wait also remembers its windows. */
const JobData = EVENT.payload.extend(WindowState.shape);

/**
 * Builds the one or two windows of a new (UL-388) or changed (UL-389) message again. The job names
 * the message's place, never its text: the windows are read as they are when it runs, so jobs may
 * repeat, run late or in any order. How it ends is in `SourceIndexer.indexChange`.
 */
@Injectable()
export class ChannelWindowsHandler implements AiIndexJobHandler {
  readonly job = EVENT.job;
  private readonly indexer: SourceIndexer;

  constructor(
    private readonly chunks: AiChunkRepository,
    private readonly embedder: AiEmbedder,
  ) {
    this.indexer = new SourceIndexer(chunks, embedder);
  }

  async run(run: AiIndexRun): Promise<AiIndexResult> {
    const { channelId, seq, ...state } = JobData.parse(run.data);
    const { model } = this.embedder;
    if (model === null) return { outcome: 'DISABLED' };
    const channel = await this.chunks.findChannel(channelId);
    if (!isIndexed(channel)) return { outcome: 'SKIPPED' };
    return this.indexer.indexChange(run, {
      source: channelSource(channelId),
      model,
      windows: windowsOfSeq(BigInt(seq), channel.lastSeq),
      names: { channelId, seq },
      state,
    });
  }
}

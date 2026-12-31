import { Injectable } from '@nestjs/common';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AiChunkRepository, standupAnswerSource } from './ai-chunk.repository.js';
import type { AiIndexJobHandler, AiIndexResult, AiIndexRun } from './ai-index-job.js';
import { SourceIndexer, WindowState } from './source-indexer.js';

const EVENT = OUTBOX_EVENTS['ai.index.standup_answer'];

/** The event names the reply; a job that had to wait also remembers its tries. */
const JobData = EVENT.payload.extend(WindowState.shape);

/**
 * Brings the chunk of a standup answer up to date (UL-392). A reply that was deleted has no answer
 * any more and ends `SKIPPED`: its chunk left in the transaction of the deletion.
 */
@Injectable()
export class StandupAnswerIndexHandler implements AiIndexJobHandler {
  readonly job = EVENT.job;
  private readonly indexer: SourceIndexer;

  constructor(
    private readonly chunks: AiChunkRepository,
    private readonly embedder: AiEmbedder,
  ) {
    this.indexer = new SourceIndexer(chunks, embedder);
  }

  async run(run: AiIndexRun): Promise<AiIndexResult> {
    const { messageId, ...state } = JobData.parse(run.data);
    const { model } = this.embedder;
    if (model === null) return { outcome: 'DISABLED' };
    const answer = await this.chunks.findStandupAnswer(messageId);
    if (answer === null) return { outcome: 'SKIPPED' };
    return this.indexer.indexChange(run, {
      source: standupAnswerSource(answer.channelId, answer.id, messageId),
      model,
      windows: [0n],
      names: { messageId },
      state,
    });
  }
}

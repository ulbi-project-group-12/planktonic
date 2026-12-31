import { Injectable } from '@nestjs/common';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AiChunkRepository, decisionSource } from './ai-chunk.repository.js';
import type { AiIndexJobHandler, AiIndexResult, AiIndexRun } from './ai-index-job.js';
import { SourceIndexer, WindowState } from './source-indexer.js';

const EVENT = OUTBOX_EVENTS['ai.index.decision'];

/** The event names the decision; a job that had to wait also remembers its tries. */
const JobData = EVENT.payload.extend(WindowState.shape);

/**
 * Brings the chunks of a decision up to date (UL-392). As `TaskIndexHandler`: the job names the
 * decision, never a text. There is no deletion: a decision goes with its project, which takes its
 * chunks with it.
 */
@Injectable()
export class DecisionIndexHandler implements AiIndexJobHandler {
  readonly job = EVENT.job;
  private readonly indexer: SourceIndexer;

  constructor(
    chunks: AiChunkRepository,
    private readonly embedder: AiEmbedder,
  ) {
    this.indexer = new SourceIndexer(chunks, embedder);
  }

  async run(run: AiIndexRun): Promise<AiIndexResult> {
    const { decisionId, ...state } = JobData.parse(run.data);
    const { model } = this.embedder;
    if (model === null) return { outcome: 'DISABLED' };
    return this.indexer.indexChange(run, {
      source: decisionSource(decisionId),
      model,
      // One piece: all the parts, which the source reads whole.
      windows: [0n],
      names: { decisionId },
      state,
    });
  }
}

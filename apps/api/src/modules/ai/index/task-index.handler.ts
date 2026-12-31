import { Injectable } from '@nestjs/common';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AiChunkRepository, taskSource } from './ai-chunk.repository.js';
import type { AiIndexJobHandler, AiIndexResult, AiIndexRun } from './ai-index-job.js';
import { SourceIndexer, WindowState } from './source-indexer.js';

const EVENT = OUTBOX_EVENTS['ai.index.task'];

/** The event names the task; a job that had to wait also remembers its tries. */
const JobData = EVENT.payload.extend(WindowState.shape);

/**
 * Brings the chunk of a task up to date (UL-391). As `ThreadIndexHandler`: the job names the task,
 * never a text, and may repeat, run late or in any order. A task that is gone ends `SKIPPED`: tasks
 * go only with their project, which takes its chunks with it.
 */
@Injectable()
export class TaskIndexHandler implements AiIndexJobHandler {
  readonly job = EVENT.job;
  private readonly indexer: SourceIndexer;

  constructor(
    chunks: AiChunkRepository,
    private readonly embedder: AiEmbedder,
  ) {
    this.indexer = new SourceIndexer(chunks, embedder);
  }

  async run(run: AiIndexRun): Promise<AiIndexResult> {
    const { taskId, ...state } = JobData.parse(run.data);
    const { model } = this.embedder;
    if (model === null) return { outcome: 'DISABLED' };
    return this.indexer.indexChange(run, {
      source: taskSource(taskId),
      model,
      // One piece, which the source reads whole.
      windows: [0n],
      names: { taskId },
      state,
    });
  }
}

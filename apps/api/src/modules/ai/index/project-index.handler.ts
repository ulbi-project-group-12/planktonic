import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AI_PRIORITY } from '../ai-priority.js';
import { AiChunkRepository, PROJECT_SOURCE_KINDS } from './ai-chunk.repository.js';
import {
  type AiIndexCounts,
  type AiIndexJobHandler,
  AiIndexNothingStoredError,
  type AiIndexResult,
  type AiIndexRun,
} from './ai-index-job.js';
import {
  AI_INDEX_SLICE_MS,
  countsText,
  indexBasis,
  SourceIndexer,
  WindowProgress,
  WindowState,
} from './source-indexer.js';

/** Sources read at a time. */
export const AI_INDEX_PAGE_SOURCES = 50;

const digits = z.string().regex(/^\d+$/);

const JobData = WindowState.extend({
  projectId: z.uuid(),
  /** The kind in work, and the id of the last source of it that is done. */
  kind: z.enum(PROJECT_SOURCE_KINDS).optional(),
  after: z.uuid().optional(),
  /** The source that the state of the windows in work belongs to. */
  item: z.uuid().optional(),
  /** The sources the whole job has done. */
  tasks: digits.optional(),
  decisions: digits.optional(),
  answers: digits.optional(),
  /** Sources since the refusals were last counted from 0, and the texts refused in them. */
  pageItems: digits.optional(),
  pageRefused: digits.optional(),
});

/**
 * Indexes what a project has besides its channels (UL-1093): its tasks, then its decisions, then the
 * answers of its standup. Each source goes through {@link SourceIndexer} with the same
 * `IndexSource` as the job of one change, so what is read, compared, sent and written, and the locks,
 * are the same; one whose text is stored costs no call. Rows whose source is gone are deleted.
 *
 * The job's data names the kind and the last source done, so a run after a pause, a wait, a crash or a
 * retry goes on there. What comes or changes behind that place has a job of its own.
 *
 * The end is as for a channel: `PARTIAL` when texts were left out, a failure when nothing of the
 * project is in the index.
 */
@Injectable()
export class ProjectIndexHandler implements AiIndexJobHandler {
  readonly job = OUTBOX_EVENTS['ai.index.project'].job;
  private readonly logger = new Logger(ProjectIndexHandler.name);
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
    const { projectId } = job;
    const { model } = this.embedder;
    if (model === null) return { outcome: 'DISABLED' };
    // As in a channel: a place says that what is before it holds vectors of its basis.
    const saved: Partial<z.infer<typeof JobData>> = job.basis === indexBasis(model) ? job : {};
    const progress = new WindowProgress(model, job);
    const { counts } = progress;
    const done = {
      tasks: Number(saved.tasks ?? 0),
      decisions: Number(saved.decisions ?? 0),
      answers: Number(saved.answers ?? 0),
    };
    let kind = saved.kind ?? PROJECT_SOURCE_KINDS[0];
    let after = saved.after;
    let item = saved.item;
    let pageItems = Number(saved.pageItems ?? 0);
    let pageRefused = Number(saved.pageRefused ?? 0);

    const end = (outcome: AiIndexResult['outcome']): AiIndexResult => {
      const { tasks, decisions, answers } = done;
      this.logger.log(
        `project ${projectId}: ${outcome} tasks=${String(tasks)} decisions=${String(decisions)} answers=${String(answers)} ${countsText(counts)}`,
      );
      return { outcome, counts, ...done };
    };
    const save = () =>
      saveData({
        projectId,
        kind,
        ...(after === undefined ? {} : { after }),
        ...(item === undefined ? {} : { item }),
        tasks: String(done.tasks),
        decisions: String(done.decisions),
        answers: String(done.answers),
        pageItems: String(pageItems),
        pageRefused: String(pageRefused),
        ...progress.data(),
      });

    const deadline = Date.now() + AI_INDEX_SLICE_MS;
    if ((await this.chunks.findProject(projectId)) === null) return end('SKIPPED');
    for (const next of PROJECT_SOURCE_KINDS.slice(PROJECT_SOURCE_KINDS.indexOf(kind))) {
      if (next !== kind) {
        kind = next;
        after = undefined;
      }
      for (;;) {
        const sources = await this.chunks.projectSources(
          kind,
          projectId,
          after,
          AI_INDEX_PAGE_SOURCES,
        );
        if (sources.length === 0) break;
        for (const source of sources) {
          // The source that was in work is gone: nothing of its state is the next one's.
          if (item !== undefined && item !== source.id) progress.drop();
          item = source.id;
          progress.refusedBefore = pageRefused;
          const outcome = await this.indexer.index({
            source,
            model,
            // One piece, which the source reads whole, as in the job of one change.
            windows: [0n],
            priority: AI_PRIORITY.BULK,
            confirmSend,
            confirmSendNow,
            deadline,
            progress,
            save,
          });
          if (outcome === 'PAUSED' || outcome === 'DISABLED') return end(outcome);
          if (outcome === 'DONE') done[kind] += 1;
          // `SKIPPED`: this source went away since it was listed.
          else progress.drop();
          // Most sources are one text, so a page for AI_INDEX_MAX_REFUSED takes many of them.
          pageItems += 1;
          pageRefused += progress.refused.length;
          if (pageItems >= AI_INDEX_PAGE_SOURCES) {
            pageItems = 0;
            pageRefused = 0;
          }
          after = source.id;
          item = undefined;
          progress.next();
          await save();
          if (Date.now() >= deadline) return end('PAUSED');
        }
      }
    }
    // The source that was in work is gone, and no other came after it.
    if (item !== undefined) progress.drop();
    counts.deleted += await this.chunks.removeOrphans(projectId);
    // A project that went away during the run.
    if ((await this.chunks.findProject(projectId)) === null) return end('SKIPPED');
    return end(await this.finalOutcome(projectId, model, counts));
  }

  /** As for a channel (`ChannelIndexHandler`). */
  private async finalOutcome(
    projectId: string,
    model: string,
    { refused, unsettled }: AiIndexCounts,
  ): Promise<'DONE' | 'PARTIAL'> {
    const models = await this.chunks.storedProjectModels(projectId);
    if (refused > 0 && !models.includes(model)) {
      throw new AiIndexNothingStoredError(`project ${projectId}`, refused);
    }
    if (refused > 0 || unsettled > 0) return 'PARTIAL';
    if (models.every((name) => name === model)) return 'DONE';
    this.logger.warn(
      `project ${projectId}: the index has rows of another model, written by another worker meanwhile; run the command again`,
    );
    return 'PARTIAL';
  }
}

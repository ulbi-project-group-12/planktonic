import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AI_PRIORITY } from '../ai-priority.js';
import {
  AiChunkRepository,
  channelSource,
  isIndexed,
  threadSource,
} from './ai-chunk.repository.js';
import {
  type AiIndexCounts,
  type AiIndexJobHandler,
  AiIndexNothingStoredError,
  type AiIndexResult,
  type AiIndexRun,
} from './ai-index-job.js';
import { AI_WINDOW_STEP, windowEnd, windowSeqs } from './channel-windows.js';
import {
  AI_INDEX_SLICE_MS,
  countsText,
  indexBasis,
  SourceIndexer,
  WindowProgress,
  WindowState,
} from './source-indexer.js';
import { threadBlockEnd, threadBlocksAfter } from './thread-chunks.js';

/** Windows read at a time. */
export const AI_INDEX_PAGE_WINDOWS = 50;

/** Blocks of a thread read at a time: 200 replies, as many as a job of one change reads. */
export const AI_INDEX_PAGE_BLOCKS = 10;

const digits = z.string().regex(/^\d+$/);

const JobData = WindowState.extend({
  channelId: z.uuid(),
  /** The first window not done yet: a `seq`, so a string. Belongs to `basis` as well. */
  cursor: digits.optional(),
  /** The last `seq` of the channel when the windows before `cursor` were read. */
  upTo: digits.optional(),
  /** Set once the windows are done: the job goes on with the threads, from the root with this `seq`. */
  threadFrom: digits.optional(),
  /** How many replies of that very root are in blocks that are done. */
  repliesDone: digits.optional(),
  /** The threads the whole job has done. */
  threads: digits.optional(),
  /** Blocks since the refusals were last counted from 0, and the texts refused in them. */
  pageBlocks: digits.optional(),
  pageRefused: digits.optional(),
});

/** Where the job is among the threads; the names are those of the job's data. */
interface ThreadPlace {
  /** 0 while the windows are not done. */
  threadFrom: bigint;
  repliesDone: bigint;
  threads: number;
  pageBlocks: number;
  pageRefused: number;
}

/**
 * Indexes one channel: its windows (UL-387), a page at a time, then every block of every thread
 * (UL-1089). The table is the progress: a window or a block whose hash is stored needs no call, so a
 * run after a crash, a closed gate or a second command continues instead of starting over. The work
 * on them is in {@link SourceIndexer}.
 *
 * The threads go by the `seq` of their roots, deleted roots and standup posts included, as replies of
 * people may hang on them. What happens behind the job's place has jobs of its own (UL-390).
 *
 * When some texts were left out the job ends `PARTIAL`, and the next command tries them again. When
 * nothing of the channel is in the index, it fails.
 *
 * Private channels are indexed like public ones, archived ones too; the search checks the reader.
 * Direct and group conversations are not (the lead's decision, 2026-12-22), and neither is their
 * text that somebody forwarded to a channel (`readIndexedMessages`).
 */
@Injectable()
export class ChannelIndexHandler implements AiIndexJobHandler {
  readonly job = OUTBOX_EVENTS['ai.index.channel'].job;
  private readonly logger = new Logger(ChannelIndexHandler.name);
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
    const { channelId } = job;
    const { model } = this.embedder;
    if (model === null) return { outcome: 'DISABLED' };
    // A place in the channel says that the windows before it hold vectors of its basis. After a
    // change of the model or the text version the job starts from the beginning.
    const saved: Partial<z.infer<typeof JobData>> = job.basis === indexBasis(model) ? job : {};
    const place: ThreadPlace = {
      threadFrom: BigInt(saved.threadFrom ?? '0'),
      repliesDone: BigInt(saved.repliesDone ?? '0'),
      threads: Number(saved.threads ?? 0),
      pageBlocks: Number(saved.pageBlocks ?? 0),
      pageRefused: Number(saved.pageRefused ?? 0),
    };
    const progress = new WindowProgress(model, job);
    const { counts } = progress;
    const end = (outcome: AiIndexResult['outcome'], upToSeq?: string): AiIndexResult => {
      const reach = upToSeq === undefined ? '' : `upToSeq=${upToSeq} `;
      const { threads } = place;
      this.logger.log(
        `channel ${channelId}: ${outcome} ${reach}threads=${String(threads)} ${countsText(counts)}`,
      );
      return { outcome, counts, threads, ...(upToSeq === undefined ? {} : { upToSeq }) };
    };

    const deadline = Date.now() + AI_INDEX_SLICE_MS;
    let from = BigInt(saved.cursor ?? '1');
    let upTo = BigInt(saved.upTo ?? '0');
    const save = () =>
      saveData({
        channelId,
        cursor: String(from),
        ...(upTo > 0n ? { upTo: String(upTo) } : {}),
        ...(place.threadFrom > 0n
          ? Object.fromEntries(Object.entries(place).map(([name, value]) => [name, String(value)]))
          : {}),
        ...progress.data(),
      });
    const work = {
      model,
      priority: AI_PRIORITY.BULK,
      confirmSend,
      confirmSendNow,
      deadline,
      progress,
      save,
    };

    while (place.threadFrom === 0n) {
      const channel = await this.chunks.findChannel(channelId);
      if (!isIndexed(channel)) return end('SKIPPED');
      const windows = windowSeqs(channel.lastSeq, from, AI_INDEX_PAGE_WINDOWS);
      const last = windows.at(-1);
      if (last === undefined) {
        progress.next();
        place.threadFrom = 1n;
        break;
      }
      // The window before was not full when it was read. With the next one open it is: it is read
      // again, as its new messages may be in no other window.
      const before = from - BigInt(AI_WINDOW_STEP);
      if (before > 0n && windowEnd(before) > upTo) {
        windows.unshift(before);
        progress.readAgain();
      }

      const source = channelSource(channelId);
      const outcome = await this.indexer.index({ ...work, source, windows });
      if (outcome !== 'DONE') return end(outcome);

      from = last + BigInt(AI_WINDOW_STEP);
      upTo = channel.lastSeq;
      progress.next(windowEnd(last) > upTo ? last : undefined);
      await save();
      if (Date.now() >= deadline) return end('PAUSED');
    }

    for (;;) {
      const root = await this.chunks.nextThread(channelId, place.threadFrom);
      if (root === null) break;
      if (root.seq !== place.threadFrom) {
        place.threadFrom = root.seq;
        place.repliesDone = 0n;
      }
      const replyCount = BigInt(root.replyCount);
      const blocks = threadBlocksAfter(place.repliesDone, replyCount, AI_INDEX_PAGE_BLOCKS);
      progress.refusedBefore = place.pageRefused;
      const source = threadSource(channelId, root.id);
      const outcome = await this.indexer.index({ ...work, source, windows: blocks });
      if (outcome !== 'DONE') return end(outcome);

      // Most threads are short, so a page for AI_INDEX_MAX_REFUSED takes the blocks of many.
      place.pageBlocks += blocks.length;
      place.pageRefused += progress.refused.length;
      if (place.pageBlocks >= AI_INDEX_PAGE_WINDOWS) {
        place.pageBlocks = 0;
        place.pageRefused = 0;
      }
      place.repliesDone = threadBlockEnd(blocks.at(-1) ?? place.repliesDone + 1n);
      // A reply sent after the count was read has a job of its own.
      if (place.repliesDone >= replyCount) {
        place.threadFrom = root.seq + 1n;
        place.repliesDone = 0n;
        place.threads += 1;
      }
      progress.next();
      await save();
      if (Date.now() >= deadline) return end('PAUSED');
    }
    // A channel that is gone has no threads either.
    if (!isIndexed(await this.chunks.findChannel(channelId))) return end('SKIPPED');
    return end(await this.finalOutcome(channelId, model, counts), String(upTo));
  }

  /**
   * `DONE` promises that the index has every message up to `upToSeq`, every thread as it was when the
   * job came to it, and only vectors of this model, as of now: a worker that still runs with another
   * model can write a row later. No check here can stop it, since nothing in the database says which
   * of two workers is the newer one.
   */
  private async finalOutcome(
    channelId: string,
    model: string,
    { refused, unsettled }: AiIndexCounts,
  ): Promise<'DONE' | 'PARTIAL'> {
    const models = await this.chunks.storedModels(channelId);
    // Not one text of a few: the model name or the provider is wrong.
    if (refused > 0 && !models.includes(model)) {
      throw new AiIndexNothingStoredError(`channel ${channelId}`, refused);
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

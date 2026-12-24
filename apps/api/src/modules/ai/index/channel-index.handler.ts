import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AiEmbedFailedError, AiEmbedResponseInvalidError } from '../ai-errors.js';
import { AI_PRIORITY } from '../ai-priority.js';
import { AiDisabledError } from '../ai-switch.js';
import { AiChunkRepository, chunkKey, type IndexChannel } from './ai-chunk.repository.js';
import {
  type AiIndexCounts,
  type AiIndexJobHandler,
  type AiIndexResult,
  type AiIndexRun,
  AiIndexNothingStoredError,
} from './ai-index-job.js';
import {
  AI_WINDOW_STEP,
  buildChannelChunks,
  type ChannelChunk,
  windowSeqs,
} from './channel-windows.js';

/** Windows read at a time. */
export const AI_INDEX_PAGE_WINDOWS = 50;

/** A long channel gives its slot back after this long, so other jobs and a deploy get their turn. */
export const AI_INDEX_SLICE_MS = 20_000;

/**
 * This many refused texts on one page are the provider's fault, not the texts': the job fails
 * instead of paying for the rest of the channel.
 */
export const AI_INDEX_MAX_REFUSED = 20;

const JobData = z.object({
  channelId: z.uuid(),
  /** The first window not done yet: a `seq`, so a string. */
  cursor: z.string().regex(/^\d+$/).optional(),
  /** Chunks of that page the provider refused or gave no usable vector for, as `versionKey`s. */
  refused: z
    .string()
    .regex(/^\d+:\d+:[0-9a-f]{64}(,\d+:\d+:[0-9a-f]{64})*$/)
    .optional(),
  /** The provider refused a whole batch of that page: its texts go one by one. */
  single: z.literal('1').optional(),
  /** Chunks left out by this job so far. */
  leftOut: z.string().regex(/^\d+$/).optional(),
});

/** Answers that may be about one text: a malformed or too long input, a request too large. */
const TEXT_REFUSED_STATUSES: readonly (number | undefined)[] = [400, 413, 422];

/**
 * Indexes one channel (UL-387): cuts it into windows, embeds the ones whose text is new and stores
 * them. The table is the progress: a window whose hash is stored needs no call, so a run after a
 * crash, a closed gate or a second command continues instead of starting over.
 *
 * A text the provider refuses, or answers with a vector that cannot be used, is left out and logged
 * by its place, so it does not keep the rest of the channel out. The job then ends `PARTIAL`, and
 * the next command tries the text again. When nothing of the channel is in the index, it fails.
 *
 * Private channels are indexed like public ones, archived ones too; the search checks the reader.
 * Direct and group conversations are not (the lead's decision, 2026-12-22).
 */
@Injectable()
export class ChannelIndexHandler implements AiIndexJobHandler {
  readonly job = OUTBOX_EVENTS['ai.index.channel'].job;
  private readonly logger = new Logger(ChannelIndexHandler.name);

  constructor(
    private readonly chunks: AiChunkRepository,
    private readonly embedder: AiEmbedder,
  ) {}

  async run({ data, save, confirmSend }: AiIndexRun): Promise<AiIndexResult> {
    const job = JobData.parse(data);
    const { channelId } = job;
    const { model } = this.embedder;
    const counts: AiIndexCounts = {
      windows: 0,
      embedded: 0,
      unchanged: 0,
      deleted: 0,
      stale: 0,
      refused: Number(job.leftOut ?? 0),
    };
    const end = (outcome: AiIndexResult['outcome']): AiIndexResult => {
      this.logger.log(
        `channel ${channelId}: ${outcome} ${Object.entries(counts)
          .map(([name, count]) => `${name}=${String(count)}`)
          .join(' ')}`,
      );
      return { outcome, counts };
    };
    if (model === null) return end('DISABLED');

    const deadline = Date.now() + AI_INDEX_SLICE_MS;
    let from = BigInt(job.cursor ?? '1');
    let refused = job.refused?.split(',') ?? [];
    let single = job.single !== undefined;
    const progress = () =>
      save({
        channelId,
        cursor: String(from),
        ...(refused.length > 0 ? { refused: refused.join(',') } : {}),
        ...(single ? { single: '1' } : {}),
        ...(counts.refused > 0 ? { leftOut: String(counts.refused) } : {}),
      });
    // A refusal holds for the text and the model it was given for: both are in the hash. Once the
    // chunk at that place is another one, it is forgotten and the new text gets its own try.
    const forgetReplaced = (windows: readonly bigint[], built: readonly ChannelChunk[]) => {
      const read = new Set(windows.map(String));
      const current = new Set(built.map(versionKey));
      const kept = refused.filter(
        (key) => !read.has(key.slice(0, key.indexOf(':'))) || current.has(key),
      );
      counts.refused -= refused.length - kept.length;
      refused = kept;
    };
    const isOpen = (chunk: ChannelChunk) => !refused.includes(versionKey(chunk));
    for (;;) {
      const channel = await this.chunks.findChannel(channelId);
      if (!isIndexed(channel)) return end('SKIPPED');
      const windows = windowSeqs(channel.lastSeq, from, AI_INDEX_PAGE_WINDOWS);
      const last = windows.at(-1);
      if (last === undefined) {
        if (counts.refused === 0) return end('DONE');
        if (await this.chunks.hasChunks(channelId, model)) return end('PARTIAL');
        // Not one text of a few: the model name or the provider is wrong.
        throw new AiIndexNothingStoredError(channelId, counts.refused);
      }

      const built = await this.build(channelId, channel.name, windows, model);
      const missing = await this.sync(channelId, model, windows, built, counts);
      counts.windows += windows.length;
      counts.unchanged += built.length - missing.length;

      // A refused text is remembered with the job, so a delayed job does not pay for it again.
      forgetReplaced(windows, built);
      // Once per page and chunk: one that changes under every call is left to the next run.
      const sent = new Set<string>();
      let pending = windowsOf(missing.filter(isOpen));
      while (pending.length > 0) {
        // Read again right before each call: a page takes a while to send, and a message deleted
        // meanwhile must not go out. Another worker may have indexed some of it, too.
        const channelNow = await this.chunks.findChannel(channelId);
        if (!isIndexed(channelNow)) return end('SKIPPED');
        const size = single ? 1 : this.embedder.batchSize;
        const next = pending.slice(0, size);
        const current = await this.build(channelId, channelNow.name, next, model);
        const absent = await this.sync(channelId, model, next, current, counts);
        forgetReplaced(next, current);
        const unsent = absent.filter((chunk) => isOpen(chunk) && !sent.has(chunkKey(chunk)));
        const batch = unsent.slice(0, size);
        if (batch.length > 0) {
          try {
            await this.embedAndWrite(channelId, model, batch, counts, confirmSend);
            for (const chunk of batch) sent.add(chunkKey(chunk));
          } catch (error) {
            if (error instanceof AiDisabledError) return end('DISABLED');
            if (batch.length > 1 && isTextRefusal(error)) {
              // One of them may be the reason, and the answer does not say which.
              single = true;
              await progress();
              continue;
            }
            const bad = refusedChunks(error, batch);
            if (bad.length === 0) throw error;
            refused = [...refused, ...bad.map(versionKey)];
            counts.refused += bad.length;
            this.logger.warn(
              `channel ${channelId}: no usable vector for the chunks ${bad.map(chunkKey).join(',')} (${reasonOf(error)})`,
            );
            const { deleted } = await this.chunks.write(channelId, model, windowsOf(bad), [], bad);
            counts.deleted += deleted;
            await progress();
            if (refused.length >= AI_INDEX_MAX_REFUSED) throw error;
          }
        }
        // Windows in many parts may need more than one call. So does a batch without its refused, and
        // their windows are read once more: the text may have been edited during the call.
        const rest = unsent.filter((chunk) => !sent.has(chunkKey(chunk)));
        pending = [...windowsOf(rest), ...pending.slice(next.length)];
        if (pending.length > 0 && Date.now() >= deadline) return end('PAUSED');
      }

      from = last + BigInt(AI_WINDOW_STEP);
      refused = [];
      single = false;
      await progress();
      if (Date.now() >= deadline) return end('PAUSED');
    }
  }

  private async build(
    channelId: string,
    name: string,
    windows: readonly bigint[],
    model: string,
  ): Promise<ChannelChunk[]> {
    const messages = await this.chunks.readMessages(channelId, windows);
    return buildChannelChunks(name, windows, messages, model);
  }

  private async embedAndWrite(
    channelId: string,
    model: string,
    batch: ChannelChunk[],
    counts: AiIndexCounts,
    beforeSend: () => Promise<void>,
  ): Promise<void> {
    const { vectors } = await this.embedder.embed({
      inputs: batch.map(({ content }) => content),
      priority: AI_PRIORITY.BULK,
      beforeSend,
    });
    const embedded = batch.flatMap((chunk, index) => {
      const vector = vectors[index];
      return vector === undefined ? [] : [{ chunk, vector }];
    });
    const result = await this.chunks.write(channelId, model, windowsOf(batch), embedded);
    counts.embedded += result.written;
    counts.stale += result.stale;
    counts.deleted += result.deleted;
  }

  /**
   * Deletes the stored rows of these windows that the text just built no longer has, and returns
   * the chunks whose text is not in the index yet.
   */
  private async sync(
    channelId: string,
    model: string,
    windows: readonly bigint[],
    built: ChannelChunk[],
    counts: AiIndexCounts,
  ): Promise<ChannelChunk[]> {
    const stored = await this.chunks.storedChunks(channelId, windows);
    const keys = new Set(built.map(chunkKey));
    const gone = stored.filter((row) => !keys.has(chunkKey(row)));
    if (gone.length > 0) {
      const { deleted } = await this.chunks.write(channelId, model, windowsOf(gone), []);
      counts.deleted += deleted;
    }
    const hashes = new Map(stored.map((row) => [chunkKey(row), row.contentHash]));
    return built.filter((chunk) => hashes.get(chunkKey(chunk)) !== chunk.contentHash);
  }
}

/** The chunks whose text or vector was refused; none when the call failed for another reason. */
function refusedChunks(error: unknown, batch: readonly ChannelChunk[]): readonly ChannelChunk[] {
  if (isTextRefusal(error)) return batch;
  if (!(error instanceof AiEmbedResponseInvalidError)) return [];
  return batch.filter((_, index) => error.inputs.includes(index));
}

function isTextRefusal(error: unknown): boolean {
  return error instanceof AiEmbedFailedError && TEXT_REFUSED_STATUSES.includes(error.status);
}

/** For the log: never the provider's own words, which may repeat the text. */
function reasonOf(error: unknown): string {
  if (error instanceof AiEmbedResponseInvalidError) return error.problem;
  if (error instanceof AiEmbedFailedError)
    return `${error.kind}, status ${String(error.status ?? 'none')}`;
  return 'unknown';
}

/** One text at one place, for one model: the hash holds the text and the model. */
function versionKey(chunk: ChannelChunk): string {
  return `${chunkKey(chunk)}:${chunk.contentHash}`;
}

function windowsOf(chunks: readonly { windowSeq: bigint }[]): bigint[] {
  return [...new Set(chunks.map(({ windowSeq }) => windowSeq))];
}

function isIndexed(channel: IndexChannel | null): channel is IndexChannel & { name: string } {
  return (channel?.type === 'PUBLIC' || channel?.type === 'PRIVATE') && channel.name !== null;
}

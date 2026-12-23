import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { OUTBOX_EVENTS } from '../../../core/outbox/outbox-events.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AI_PRIORITY } from '../ai-priority.js';
import { AiChunkRepository, chunkKey, type IndexChannel } from './ai-chunk.repository.js';
import type {
  AiIndexCounts,
  AiIndexJobHandler,
  AiIndexResult,
  AiIndexRun,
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

const JobData = z.object({
  channelId: z.uuid(),
  /** The first window not done yet: a `seq`, so a string. */
  cursor: z.string().regex(/^\d+$/).optional(),
});

/**
 * Indexes one channel (UL-387): cuts it into windows, embeds the ones whose text is new and stores
 * them. The table is the progress: a window whose hash is stored needs no call, so a run after a
 * crash, a closed gate or a second command continues instead of starting over.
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

  async run({ data, save, enabled }: AiIndexRun): Promise<AiIndexResult> {
    const { channelId, cursor } = JobData.parse(data);
    const { model } = this.embedder;
    const counts: AiIndexCounts = { windows: 0, embedded: 0, unchanged: 0, deleted: 0, stale: 0 };
    const end = (outcome: AiIndexResult['outcome']): AiIndexResult => {
      this.logger.log(
        `channel ${channelId}: ${outcome} ${Object.entries(counts)
          .map(([name, count]) => `${name}=${String(count)}`)
          .join(' ')}`,
      );
      return { outcome, counts };
    };
    if (model === null || !enabled()) return end('DISABLED');

    const deadline = Date.now() + AI_INDEX_SLICE_MS;
    let from = BigInt(cursor ?? '1');
    for (;;) {
      const channel = await this.chunks.findChannel(channelId);
      if (!isIndexed(channel)) return end('SKIPPED');
      const windows = windowSeqs(channel.lastSeq, from, AI_INDEX_PAGE_WINDOWS);
      const last = windows.at(-1);
      if (last === undefined) return end('DONE');

      const built = await this.build(channelId, channel.name, windows, model);
      const missing = await this.sync(channelId, model, windows, built, counts);
      counts.windows += windows.length;
      counts.unchanged += built.length - missing.length;

      // Once per page and chunk: one that changes under every call is left to the next run.
      const sent = new Set<string>();
      let pending = windowsOf(missing);
      while (pending.length > 0) {
        if (!enabled()) return end('DISABLED');
        // Read again right before each call: a page takes a while to send, and a message deleted
        // meanwhile must not go out, and its row goes. Another worker may have indexed some, too.
        const channelNow = await this.chunks.findChannel(channelId);
        if (!isIndexed(channelNow)) return end('SKIPPED');
        const next = pending.slice(0, this.embedder.batchSize);
        const current = await this.build(channelId, channelNow.name, next, model);
        const unsent = (await this.sync(channelId, model, next, current, counts)).filter(
          (chunk) => !sent.has(chunkKey(chunk)),
        );
        const batch = unsent.slice(0, this.embedder.batchSize);
        if (batch.length > 0) await this.embedAndWrite(channelId, model, batch, counts);
        for (const chunk of batch) sent.add(chunkKey(chunk));
        // Windows in many parts may need more than one call.
        pending = [...windowsOf(unsent.slice(batch.length)), ...pending.slice(next.length)];
        if (pending.length > 0 && Date.now() >= deadline) return end('PAUSED');
      }

      from = last + BigInt(AI_WINDOW_STEP);
      await save({ channelId, cursor: String(from) });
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
  ): Promise<void> {
    const { vectors } = await this.embedder.embed({
      inputs: batch.map(({ content }) => content),
      priority: AI_PRIORITY.BULK,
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

function windowsOf(chunks: readonly { windowSeq: bigint }[]): bigint[] {
  return [...new Set(chunks.map(({ windowSeq }) => windowSeq))];
}

function isIndexed(channel: IndexChannel | null): channel is IndexChannel & { name: string } {
  return (channel?.type === 'PUBLIC' || channel?.type === 'PRIVATE') && channel.name !== null;
}

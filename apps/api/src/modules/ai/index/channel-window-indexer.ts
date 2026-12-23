import type { AiEmbedder } from '../ai-embedder.js';
import type { AiPriority } from '../ai-priority.js';
import { type AiChunkRepository, chunkKey, type IndexChannel } from './ai-chunk.repository.js';
import type { AiIndexCounts, AiIndexResult } from './ai-index-job.js';
import { buildChannelChunks, type ChannelChunk } from './channel-windows.js';

export interface WindowIndexRun {
  channelId: string;
  channelName: string;
  model: string;
  /** The windows to bring up to date, in `seq` order. */
  windows: readonly bigint[];
  priority: AiPriority;
  /** Asked before every model call. */
  enabled: () => boolean;
  /** No further model call after this time. */
  deadline?: number;
}

/**
 * Brings some windows of a channel up to date with its live messages: deletes the rows whose text
 * is gone and embeds the chunks whose text is new. Shared by every job that indexes a channel. A
 * window whose hash is stored needs no call, so running it again is free.
 */
export class ChannelWindowIndexer {
  constructor(
    private readonly chunks: AiChunkRepository,
    private readonly embedder: AiEmbedder,
  ) {}

  /** `DONE` when these windows are done; `counts` is added to as the work goes. */
  async index(run: WindowIndexRun, counts: AiIndexCounts): Promise<AiIndexResult['outcome']> {
    const { channelId, channelName, model, windows, enabled, deadline = Infinity } = run;
    const built = await this.build(channelId, channelName, windows, model);
    const missing = await this.sync(channelId, model, windows, built, counts);
    counts.windows += windows.length;
    counts.unchanged += built.length - missing.length;

    // Once per run and chunk: one that changes under every call is left to the next run.
    const sent = new Set<string>();
    let pending = windowsOf(missing);
    while (pending.length > 0) {
      if (!enabled()) return 'DISABLED';
      // Read again right before each call: many windows take a while to send. The text of a message
      // deleted meanwhile must not go out, and another worker may have done some of the work.
      const channelNow = await this.chunks.findChannel(channelId);
      if (!isIndexed(channelNow)) return 'SKIPPED';
      const next = pending.slice(0, this.embedder.batchSize);
      const current = await this.build(channelId, channelNow.name, next, model);
      const unsent = (await this.sync(channelId, model, next, current, counts)).filter(
        (chunk) => !sent.has(chunkKey(chunk)),
      );
      const batch = unsent.slice(0, this.embedder.batchSize);
      if (batch.length > 0) await this.embedAndWrite(run, batch, counts);
      for (const chunk of batch) sent.add(chunkKey(chunk));
      // Windows in many parts may need more than one call.
      pending = [...windowsOf(unsent.slice(batch.length)), ...pending.slice(next.length)];
      if (pending.length > 0 && Date.now() >= deadline) return 'PAUSED';
    }
    return 'DONE';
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
    { channelId, model, priority }: WindowIndexRun,
    batch: ChannelChunk[],
    counts: AiIndexCounts,
  ): Promise<void> {
    const { vectors } = await this.embedder.embed({
      inputs: batch.map(({ content }) => content),
      priority,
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

export function isIndexed(
  channel: IndexChannel | null,
): channel is IndexChannel & { name: string } {
  return (channel?.type === 'PUBLIC' || channel?.type === 'PRIVATE') && channel.name !== null;
}

export function noCounts(): AiIndexCounts {
  return { windows: 0, embedded: 0, unchanged: 0, deleted: 0, stale: 0 };
}

/** Numbers only, for a log line. */
export function countsText(counts: AiIndexCounts): string {
  return Object.entries(counts)
    .map(([name, count]) => `${name}=${String(count)}`)
    .join(' ');
}

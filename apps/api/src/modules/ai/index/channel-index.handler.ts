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
  AI_CHUNK_TEXT_VERSION,
  AI_WINDOW_STEP,
  buildChannelChunks,
  type ChannelChunk,
  windowEnd,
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

/**
 * How often one place of a page is tried. A text that changes under every try would otherwise keep
 * the job, and the bill, running for as long as somebody edits it.
 */
export const AI_INDEX_MAX_TRIES = 3;

const JobData = z.object({
  channelId: z.uuid(),
  /** The text version and the model that the fields below belong to. */
  basis: z.string().optional(),
  /** The first window not done yet: a `seq`, so a string. */
  cursor: z.string().regex(/^\d+$/).optional(),
  /** The last `seq` of the channel when the windows before `cursor` were read. */
  upTo: z.string().regex(/^\d+$/).optional(),
  /** Chunks of that page the provider refused or gave no usable vector for, as `versionKey`s. */
  refused: z
    .string()
    .regex(/^\d+:\d+:[0-9a-f]{64}(,\d+:\d+:[0-9a-f]{64})*$/)
    .optional(),
  /** The provider refused a whole batch of that page: its texts go one by one. */
  single: z.literal('1').optional(),
  /** Tries of that page's chunks, `chunkKey=count`; one more than the limit once it is counted. */
  tries: z
    .string()
    .regex(/^\d+:\d+=\d+(,\d+:\d+=\d+)*$/)
    .optional(),
  /** Chunks left out by this job so far: refused, and changed at every try. */
  leftOut: z.string().regex(/^\d+$/).optional(),
  unsettled: z.string().regex(/^\d+$/).optional(),
});

/** The text of some chunks changed after the batch was built: nothing was sent. */
class BatchChangedError extends Error {
  constructor(readonly changed: readonly ChannelChunk[]) {
    super('The text changed before the call');
    this.name = 'BatchChangedError';
  }
}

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
 * What people did meanwhile counts at every step. The text is read again right before its call: one
 * that this read no longer finds, or finds changed, does not go out. It is read once
 * more under a lock before its vector is stored. What changed is built and tried again.
 *
 * Private channels are indexed like public ones, archived ones too; the search checks the reader.
 * Direct and group conversations are not (the lead's decision, 2026-12-22), and neither is their
 * text that somebody forwarded to a channel (`readWindowMessages`).
 */
@Injectable()
export class ChannelIndexHandler implements AiIndexJobHandler {
  readonly job = OUTBOX_EVENTS['ai.index.channel'].job;
  private readonly logger = new Logger(ChannelIndexHandler.name);

  constructor(
    private readonly chunks: AiChunkRepository,
    private readonly embedder: AiEmbedder,
  ) {}

  async run({ data, save, confirmSend, confirmSendNow }: AiIndexRun): Promise<AiIndexResult> {
    const job = JobData.parse(data);
    const { channelId } = job;
    const { model } = this.embedder;
    // A place in the channel says that the windows before it hold vectors of this model and text
    // version. After a change of either the job starts from the beginning.
    const basis = `${String(AI_CHUNK_TEXT_VERSION)}:${model ?? ''}`;
    const saved: Partial<z.infer<typeof JobData>> = job.basis === basis ? job : {};
    const counts: AiIndexCounts = {
      windows: 0,
      embedded: 0,
      unchanged: 0,
      deleted: 0,
      stale: 0,
      refused: Number(saved.leftOut ?? 0),
      unsettled: Number(saved.unsettled ?? 0),
    };
    const end = (outcome: AiIndexResult['outcome'], upToSeq?: string): AiIndexResult => {
      const reach = upToSeq === undefined ? '' : `upToSeq=${upToSeq} `;
      this.logger.log(
        `channel ${channelId}: ${outcome} ${reach}${Object.entries(counts)
          .map(([name, count]) => `${name}=${String(count)}`)
          .join(' ')}`,
      );
      return { outcome, counts, ...(upToSeq === undefined ? {} : { upToSeq }) };
    };
    if (model === null) return end('DISABLED');

    const deadline = Date.now() + AI_INDEX_SLICE_MS;
    let from = BigInt(saved.cursor ?? '1');
    let upTo = BigInt(saved.upTo ?? '0');
    let refused = saved.refused?.split(',') ?? [];
    let single = saved.single !== undefined;
    const tries = new Map(
      saved.tries?.split(',').map((entry) => {
        const [key = '', count] = entry.split('=');
        return [key, Number(count)] as const;
      }),
    );
    const progress = () =>
      save({
        channelId,
        basis,
        cursor: String(from),
        ...(upTo > 0n ? { upTo: String(upTo) } : {}),
        ...(refused.length > 0 ? { refused: refused.join(',') } : {}),
        ...(single ? { single: '1' } : {}),
        ...(tries.size > 0
          ? { tries: [...tries].map(([key, count]) => `${key}=${String(count)}`).join(',') }
          : {}),
        ...(counts.refused > 0 ? { leftOut: String(counts.refused) } : {}),
        ...(counts.unsettled > 0 ? { unsettled: String(counts.unsettled) } : {}),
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
    const isRefused = (chunk: ChannelChunk) => refused.includes(versionKey(chunk));
    const triesOf = (chunk: ChannelChunk) => tries.get(chunkKey(chunk)) ?? 0;
    const tried = (chunks: readonly ChannelChunk[]) => {
      for (const chunk of chunks) tries.set(chunkKey(chunk), triesOf(chunk) + 1);
    };
    for (;;) {
      const channel = await this.chunks.findChannel(channelId);
      if (!isIndexed(channel)) return end('SKIPPED');
      const windows = windowSeqs(channel.lastSeq, from, AI_INDEX_PAGE_WINDOWS);
      const last = windows.at(-1);
      if (last === undefined) {
        return end(await this.finalOutcome(channelId, model, counts), String(upTo));
      }
      // The window before was not full when it was read. With the next one open it is: it is read
      // again, as its new messages may be in no other window.
      const before = from - BigInt(AI_WINDOW_STEP);
      if (before > 0n && windowEnd(before) > upTo) windows.unshift(before);

      const built = await this.build(channelId, channel.name, windows, model);
      const missing = await this.sync(channelId, model, windows, built, counts);
      counts.windows += windows.length;
      counts.unchanged += built.length - missing.length;

      // A refused text is remembered with the job, so a delayed job does not pay for it again.
      forgetReplaced(windows, built);
      let pending = windowsOf(
        missing.filter((chunk) => !isRefused(chunk) && triesOf(chunk) <= AI_INDEX_MAX_TRIES),
      );
      for (let first = true; pending.length > 0; first = false) {
        if (!first && Date.now() >= deadline) return end('PAUSED');
        // Read again for each call: a page takes a while to send, and another worker may have
        // indexed some of it.
        const channelNow = await this.chunks.findChannel(channelId);
        if (!isIndexed(channelNow)) return end('SKIPPED');
        const size = single ? 1 : this.embedder.batchSize;
        const next = pending.slice(0, size);
        const current = await this.build(channelId, channelNow.name, next, model);
        const absent = await this.sync(channelId, model, next, current, counts);
        forgetReplaced(next, current);
        const open = absent.filter((chunk) => !isRefused(chunk));

        const restless = open.filter((chunk) => triesOf(chunk) === AI_INDEX_MAX_TRIES);
        if (restless.length > 0) {
          tried(restless);
          counts.unsettled += restless.length;
          this.logger.warn(
            `channel ${channelId}: the chunks ${restless.map(chunkKey).join(',')} changed at every try and are left out`,
          );
          counts.deleted += (
            await this.chunks.write(channelId, model, windowsOf(restless), [], restless)
          ).deleted;
          await progress();
        }

        const unsent = open.filter((chunk) => triesOf(chunk) < AI_INDEX_MAX_TRIES);
        const batch = unsent.slice(0, size);
        // Windows with a chunk that is not done stay: they are read and built once more.
        let rest = unsent;
        if (batch.length > 0) {
          try {
            const { vectors } = await this.embedder.embed({
              inputs: batch.map(({ content }) => content),
              priority: AI_PRIORITY.BULK,
              beforeSend: async () => {
                await confirmSend();
                const changed = await this.changedSince(channelId, model, batch);
                if (changed.length > 0) throw new BatchChangedError(changed);
                // The switch may have gone off during those reads. No wait from here to the call.
                confirmSendNow();
              },
            });
            const stale = await this.store(channelId, model, batch, (at) => vectors[at], counts);
            if (stale === 0) rest = unsent.slice(batch.length);
            tried(batch);
          } catch (error) {
            if (error instanceof AiDisabledError) return end('DISABLED');
            if (error instanceof BatchChangedError) {
              tried(error.changed);
              await progress();
              continue;
            }
            if (batch.length > 1 && isTextRefusal(error)) {
              // One of them may be the reason, and the answer does not say which.
              single = true;
              await progress();
              continue;
            }
            const bad = refusedChunks(error, batch);
            if (bad.length === 0) throw error;
            tried(batch);
            refused = [...refused, ...bad.map(versionKey)];
            counts.refused += bad.length;
            this.logger.warn(
              `channel ${channelId}: no usable vector for the chunks ${bad.map(chunkKey).join(',')} (${reasonOf(error)})`,
            );
            const usable = error instanceof AiEmbedResponseInvalidError ? error.usable : undefined;
            await this.store(channelId, model, batch, (at) => usable?.get(at), counts, bad);
            if (refused.length >= AI_INDEX_MAX_REFUSED) throw error;
          }
          await progress();
        }
        pending = [...windowsOf(rest), ...pending.slice(next.length)];
      }

      from = last + BigInt(AI_WINDOW_STEP);
      upTo = channel.lastSeq;
      refused = [];
      single = false;
      tries.clear();
      await progress();
      if (Date.now() >= deadline) return end('PAUSED');
    }
  }

  /**
   * `DONE` promises that the index has every message up to `upToSeq`, and only vectors of this model,
   * as of now: a worker that still runs with another model can write a row later. No check here can
   * stop it, since nothing in the database says which of two workers is the newer one.
   */
  private async finalOutcome(
    channelId: string,
    model: string,
    { refused, unsettled }: AiIndexCounts,
  ): Promise<'DONE' | 'PARTIAL'> {
    const models = await this.chunks.storedModels(channelId);
    // Not one text of a few: the model name or the provider is wrong.
    if (refused > 0 && !models.includes(model)) {
      throw new AiIndexNothingStoredError(channelId, refused);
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

  /** The chunks of a batch that the channel does not have any more as they were built. */
  private async changedSince(
    channelId: string,
    model: string,
    batch: readonly ChannelChunk[],
  ): Promise<ChannelChunk[]> {
    const channel = await this.chunks.findChannel(channelId);
    if (!isIndexed(channel)) return [...batch];
    const current = new Set(
      (await this.build(channelId, channel.name, windowsOf(batch), model)).map(versionKey),
    );
    return batch.filter((chunk) => !current.has(versionKey(chunk)));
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

  /** Stores the vectors of a batch whose text still holds; returns how many were dropped. */
  private async store(
    channelId: string,
    model: string,
    batch: readonly ChannelChunk[],
    vectorAt: (at: number) => readonly number[] | undefined,
    counts: AiIndexCounts,
    leftOut: readonly ChannelChunk[] = [],
  ): Promise<number> {
    const embedded = batch.flatMap((chunk, at) => {
      const vector = vectorAt(at);
      return vector === undefined ? [] : [{ chunk, vector }];
    });
    const result = await this.chunks.write(channelId, model, windowsOf(batch), embedded, leftOut);
    counts.embedded += result.written;
    counts.stale += result.stale;
    counts.deleted += result.deleted;
    return result.stale;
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

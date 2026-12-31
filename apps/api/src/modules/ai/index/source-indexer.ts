import { Logger } from '@nestjs/common';
import { z } from 'zod';
import type { AiEmbedder } from '../ai-embedder.js';
import { AiEmbedFailedError, AiEmbedResponseInvalidError } from '../ai-errors.js';
import { AI_PRIORITY, type AiPriority } from '../ai-priority.js';
import { AiDisabledError } from '../ai-switch.js';
import { type AiChunkRepository, chunkKey, type IndexSource } from './ai-chunk.repository.js';
import {
  type AiIndexCounts,
  type AiIndexResult,
  type AiIndexRun,
  AiIndexUnsettledError,
} from './ai-index-job.js';
import { AI_CHUNK_TEXT_VERSION, type SourceChunk } from './chunk-text.js';

/** A long job gives its slot back after this long, so other jobs and a deploy get their turn. */
export const AI_INDEX_SLICE_MS = 20_000;

/**
 * This many refused texts on one page, 50 windows or about 50 blocks of threads, are the provider's
 * fault, not the texts': the job fails instead of paying for the rest of the channel.
 */
export const AI_INDEX_MAX_REFUSED = 20;

/**
 * How often one place of a page is tried. A text that changes under every try would otherwise keep
 * the job, and the bill, running for as long as somebody edits it.
 */
export const AI_INDEX_MAX_TRIES = 3;

/** What a job remembers of the windows in work, as it stands in the job's data. */
export const WindowState = z.object({
  /** The text version and the model that the fields below belong to. */
  basis: z.string().optional(),
  /** Chunks the provider refused or gave no usable vector for, as `versionKey`s. */
  refused: z
    .string()
    .regex(/^\d+:\d+:[0-9a-f]{64}(,\d+:\d+:[0-9a-f]{64})*$/)
    .optional(),
  /** The provider refused a whole batch: the texts go one by one. */
  single: z.literal('1').optional(),
  /** Tries per chunk, `chunkKey=count`; one more than the limit once it is counted. */
  tries: z
    .string()
    .regex(/^\d+:\d+=\d+(,\d+:\d+=\d+)*$/)
    .optional(),
  /** Chunks left out by the whole job so far: refused, and changed at every try. */
  leftOut: z.string().regex(/^\d+$/).optional(),
  unsettled: z.string().regex(/^\d+$/).optional(),
  /** How many of `unsettled` are in the last window, which may be read again. */
  lastUnsettled: z.string().regex(/^\d+$/).optional(),
});

/**
 * The names a saved state and a saved place belong to: they speak of vectors of this model and text
 * version. After a change of either a job starts from the beginning.
 */
export const indexBasis = (model: string): string => `${String(AI_CHUNK_TEXT_VERSION)}:${model}`;

/** The state of the windows in work, and the counts of the job. */
export class WindowProgress {
  refused: string[];
  /** Refused on this page before the windows in work, for AI_INDEX_MAX_REFUSED. */
  refusedBefore = 0;
  single: boolean;
  readonly tries: Map<string, number>;
  readonly counts: AiIndexCounts;
  private lastUnsettled: number;
  private readonly basis: string;

  constructor(model: string, data: z.infer<typeof WindowState>) {
    this.basis = indexBasis(model);
    const saved = data.basis === this.basis ? data : {};
    this.refused = saved.refused?.split(',') ?? [];
    this.single = saved.single !== undefined;
    this.tries = new Map(
      saved.tries?.split(',').map((entry) => {
        const [key = '', count] = entry.split('=');
        return [key, Number(count)] as const;
      }),
    );
    this.counts = {
      windows: 0,
      embedded: 0,
      unchanged: 0,
      deleted: 0,
      stale: 0,
      refused: Number(saved.leftOut ?? 0),
      unsettled: Number(saved.unsettled ?? 0),
    };
    this.lastUnsettled = Number(saved.lastUnsettled ?? 0);
  }

  /** For the job's data. The handler adds what names its work: saving replaces the data. */
  data(): Record<string, string> {
    const { refused, unsettled } = this.counts;
    return {
      basis: this.basis,
      ...(this.refused.length > 0 ? { refused: this.refused.join(',') } : {}),
      ...(this.single ? { single: '1' } : {}),
      ...(this.tries.size > 0
        ? { tries: [...this.tries].map(([key, count]) => `${key}=${String(count)}`).join(',') }
        : {}),
      ...(refused > 0 ? { leftOut: String(refused) } : {}),
      ...(unsettled > 0 ? { unsettled: String(unsettled) } : {}),
      ...(this.lastUnsettled > 0 ? { lastUnsettled: String(this.lastUnsettled) } : {}),
    };
  }

  /**
   * These windows are done, and the counts go on to the next ones. `open` is the last window when it
   * was not full: it may be read again, so what was left out of it is remembered, too. A refused text
   * that is still the same is then neither sent nor counted twice, and one that changed is no longer
   * counted.
   */
  next(open?: bigint): void {
    const isOpen = (key: string) => open !== undefined && key.startsWith(`${String(open)}:`);
    this.refused = this.refused.filter(isOpen);
    this.lastUnsettled = [...this.tries].filter(
      ([key, count]) => isOpen(key) && count > AI_INDEX_MAX_TRIES,
    ).length;
    this.single = false;
    this.tries.clear();
  }

  /**
   * The source in work is gone, and so is what was left out of it: it no longer counts. For a job
   * that goes through sources one by one, where nothing reads that place again.
   */
  drop(): void {
    this.counts.refused -= this.refused.length;
    this.counts.unsettled -= [...this.tries.values()].filter(
      (count) => count > AI_INDEX_MAX_TRIES,
    ).length;
    this.next();
  }

  /** The job gets another attempt: what kept changing is tried anew. */
  forgetTries(): void {
    this.tries.clear();
    this.counts.unsettled = 0;
    this.lastUnsettled = 0;
  }

  /** The last window is read again: what kept changing in it gets its tries, and is counted, anew. */
  readAgain(): void {
    this.counts.unsettled -= this.lastUnsettled;
    this.lastUnsettled = 0;
  }
}

export interface SourceIndexRun {
  source: IndexSource;
  model: string;
  /** The pieces of the source to bring up to date, in order. */
  windows: readonly bigint[];
  priority: AiPriority;
  /** As in `AiIndexRun`. */
  confirmSend: () => Promise<void>;
  confirmSendNow: () => void;
  /** Only the first call may start after this time. */
  deadline: number;
  progress: WindowProgress;
  /** Stores `progress.data()` in the job, together with what names the job's work. */
  save: () => Promise<void>;
}

/** The text of some chunks changed after the batch was built: nothing was sent. */
class BatchChangedError extends Error {
  constructor(readonly changed: readonly SourceChunk[]) {
    super('The text changed before the call');
    this.name = 'BatchChangedError';
  }
}

/** Answers that may be about one text: a malformed or too long input, a request too large. */
const TEXT_REFUSED_STATUSES: readonly (number | undefined)[] = [400, 413, 422];

/**
 * Brings some pieces of a source, windows of a channel or blocks of a thread, up to date with its
 * live text: deletes the rows whose text is gone and embeds the chunks whose text is new. Shared by
 * every job of the index; they are called windows here. A window whose hash is stored needs no call,
 * so running it again is free.
 *
 * What people did meanwhile counts at every step. The text is read again right before its call: one
 * that this read no longer finds, or finds changed, does not go out. It is read once more under a
 * lock before its vector is stored. What changed is built and tried again.
 *
 * A text the provider refuses, or answers with a vector that cannot be used, is left out and logged
 * by its place, so it does not keep the rest out.
 */
export class SourceIndexer {
  private readonly logger = new Logger(SourceIndexer.name);

  constructor(
    private readonly chunks: AiChunkRepository,
    private readonly embedder: AiEmbedder,
  ) {}

  /** `DONE`: each of these windows was tried; what was left out is in the counts. */
  async index(run: SourceIndexRun): Promise<'DONE' | 'SKIPPED' | 'DISABLED' | 'PAUSED'> {
    const { source, model, windows, priority, deadline, save } = run;
    const { confirmSend, confirmSendNow, progress: state } = run;
    const { counts } = state;
    // A refusal holds for the text and the model it was given for: both are in the hash. Once the
    // chunk at that place is another one, it is forgotten and the new text gets its own try. A place
    // that kept changing is no longer counted once it is gone; one that is still there has no try left.
    const forgetReplaced = (windows: readonly bigint[], built: readonly SourceChunk[]) => {
      const read = new Set(windows.map(String));
      const isRead = (key: string) => read.has(key.slice(0, key.indexOf(':')));
      const current = new Set(built.map(versionKey));
      const kept = state.refused.filter((key) => !isRead(key) || current.has(key));
      counts.refused -= state.refused.length - kept.length;
      state.refused = kept;
      const places = new Set(built.map(chunkKey));
      for (const [key, count] of state.tries) {
        if (count <= AI_INDEX_MAX_TRIES || !isRead(key) || places.has(key)) continue;
        state.tries.delete(key);
        counts.unsettled -= 1;
      }
    };
    const isRefused = (chunk: SourceChunk) => state.refused.includes(versionKey(chunk));
    const triesOf = (chunk: SourceChunk) => state.tries.get(chunkKey(chunk)) ?? 0;
    const tried = (chunks: readonly SourceChunk[]) => {
      for (const chunk of chunks) state.tries.set(chunkKey(chunk), triesOf(chunk) + 1);
    };

    const built = await this.chunks.currentChunks(source, windows, model);
    if (built === null) return 'SKIPPED';
    const missing = await this.sync(source, model, windows, built, counts);
    counts.windows += windows.length;
    counts.unchanged += built.length - missing.length;

    // A refused text is remembered with the job, so a delayed job does not pay for it again.
    forgetReplaced(windows, built);
    let pending = windowsOf(
      missing.filter((chunk) => !isRefused(chunk) && triesOf(chunk) <= AI_INDEX_MAX_TRIES),
    );
    for (let first = true; pending.length > 0; first = false) {
      if (!first && Date.now() >= deadline) return 'PAUSED';
      // Read again for each call: a page takes a while to send, and another worker may have
      // indexed some of it.
      const size = state.single ? 1 : this.embedder.batchSize;
      const next = pending.slice(0, size);
      const current = await this.chunks.currentChunks(source, next, model);
      if (current === null) return 'SKIPPED';
      const absent = await this.sync(source, model, next, current, counts);
      forgetReplaced(next, current);
      const open = absent.filter((chunk) => !isRefused(chunk));

      const restless = open.filter((chunk) => triesOf(chunk) === AI_INDEX_MAX_TRIES);
      if (restless.length > 0) {
        tried(restless);
        counts.unsettled += restless.length;
        this.logger.warn(
          `${source.label}: the chunks ${restless.map(chunkKey).join(',')} changed at every try and are left out`,
        );
        counts.deleted += (
          await this.chunks.writeSource(source, model, windowsOf(restless), [], restless)
        ).deleted;
        await save();
      }

      const unsent = open.filter((chunk) => triesOf(chunk) < AI_INDEX_MAX_TRIES);
      const batch = unsent.slice(0, size);
      // Windows with a chunk that is not done stay: they are read and built once more.
      let rest = unsent;
      if (batch.length > 0) {
        try {
          const { vectors } = await this.embedder.embed({
            inputs: batch.map(({ content }) => content),
            priority,
            beforeSend: async () => {
              await confirmSend();
              const changed = await this.changedSince(source, model, batch);
              if (changed.length > 0) throw new BatchChangedError(changed);
              // The switch may have gone off during those reads. No wait from here to the call.
              confirmSendNow();
            },
          });
          const stale = await this.store(source, model, batch, (at) => vectors[at], counts);
          if (stale === 0) rest = unsent.slice(batch.length);
          tried(batch);
        } catch (error) {
          if (error instanceof AiDisabledError) return 'DISABLED';
          if (error instanceof BatchChangedError) {
            tried(error.changed);
            await save();
            continue;
          }
          if (batch.length > 1 && isTextRefusal(error)) {
            // One of them may be the reason, and the answer does not say which.
            state.single = true;
            await save();
            continue;
          }
          const bad = refusedChunks(error, batch);
          if (bad.length === 0) throw error;
          tried(batch);
          state.refused = [...state.refused, ...bad.map(versionKey)];
          counts.refused += bad.length;
          this.logger.warn(
            `${source.label}: no usable vector for the chunks ${bad.map(chunkKey).join(',')} (${reasonOf(error)})`,
          );
          const usable = error instanceof AiEmbedResponseInvalidError ? error.usable : undefined;
          await this.store(source, model, batch, (at) => usable?.get(at), counts, bad);
          if (state.refusedBefore + state.refused.length >= AI_INDEX_MAX_REFUSED) throw error;
        }
        await save();
      }
      pending = [...windowsOf(rest), ...pending.slice(next.length)];
    }
    return 'DONE';
  }

  /**
   * A job of one change (UL-388, UL-390): `names` say what changed, so they stay in the job's data.
   *
   * While such a job waits, the events of the same pieces are dropped (`OUTBOX_EVENTS`), so it must not
   * end with a text left out because it kept changing: it fails instead, and its next attempt starts
   * anew.
   *
   * It says nothing about the rest of the source, which may not be indexed at all: a text that was left
   * out ends it `PARTIAL`, also when the source has no other row.
   */
  async indexChange(
    { save: saveData, confirmSend, confirmSendNow }: AiIndexRun,
    change: {
      source: IndexSource;
      model: string;
      windows: readonly bigint[];
      names: Record<string, string>;
      state: z.infer<typeof WindowState>;
    },
  ): Promise<AiIndexResult> {
    const { source, model, windows, names, state } = change;
    const progress = new WindowProgress(model, state);
    const { counts } = progress;
    // The names again every time: without them the job could not go on after a delay.
    const save = () => saveData({ ...names, ...progress.data() });
    const tried = await this.index({
      source,
      model,
      windows,
      priority: AI_PRIORITY.BACKGROUND,
      confirmSend,
      confirmSendNow,
      deadline: Date.now() + AI_INDEX_SLICE_MS,
      progress,
      save,
    });
    if (tried === 'DONE' && counts.unsettled > 0) {
      const error = new AiIndexUnsettledError(source.label, counts.unsettled);
      progress.forgetTries();
      await save();
      throw error;
    }
    const outcome = tried === 'DONE' && counts.refused > 0 ? 'PARTIAL' : tried;
    // One line per change of the whole product: not at the normal level.
    this.logger.debug(`${source.label} ${windows.join(',')}: ${outcome} ${countsText(counts)}`);
    return { outcome, counts };
  }

  /** The chunks of a batch that the source does not have any more as they were built. */
  private async changedSince(
    source: IndexSource,
    model: string,
    batch: readonly SourceChunk[],
  ): Promise<SourceChunk[]> {
    const built = await this.chunks.currentChunks(source, windowsOf(batch), model);
    const current = new Set(built?.map(versionKey));
    return batch.filter((chunk) => !current.has(versionKey(chunk)));
  }

  /** Stores the vectors of a batch whose text still holds; returns how many were dropped. */
  private async store(
    source: IndexSource,
    model: string,
    batch: readonly SourceChunk[],
    vectorAt: (at: number) => readonly number[] | undefined,
    counts: AiIndexCounts,
    leftOut: readonly SourceChunk[] = [],
  ): Promise<number> {
    const embedded = batch.flatMap((chunk, at) => {
      const vector = vectorAt(at);
      return vector === undefined ? [] : [{ chunk, vector }];
    });
    const result = await this.chunks.writeSource(
      source,
      model,
      windowsOf(batch),
      embedded,
      leftOut,
    );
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
    source: IndexSource,
    model: string,
    windows: readonly bigint[],
    built: SourceChunk[],
    counts: AiIndexCounts,
  ): Promise<SourceChunk[]> {
    const stored = await this.chunks.storedChunks(source, windows);
    const keys = new Set(built.map(chunkKey));
    const gone = stored.filter((row) => !keys.has(chunkKey(row)));
    if (gone.length > 0) {
      const { deleted } = await this.chunks.writeSource(source, model, windowsOf(gone), []);
      counts.deleted += deleted;
    }
    const hashes = new Map(stored.map((row) => [chunkKey(row), row.contentHash]));
    return built.filter((chunk) => hashes.get(chunkKey(chunk)) !== chunk.contentHash);
  }
}

/** The chunks whose text or vector was refused; none when the call failed for another reason. */
function refusedChunks(error: unknown, batch: readonly SourceChunk[]): readonly SourceChunk[] {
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
function versionKey(chunk: SourceChunk): string {
  return `${chunkKey(chunk)}:${chunk.contentHash}`;
}

function windowsOf(chunks: readonly { windowSeq: bigint }[]): bigint[] {
  return [...new Set(chunks.map(({ windowSeq }) => windowSeq))];
}

/** Numbers only, for a log line. */
export function countsText(counts: AiIndexCounts): string {
  return Object.entries(counts)
    .map(([name, count]) => `${name}=${String(count)}`)
    .join(' ');
}

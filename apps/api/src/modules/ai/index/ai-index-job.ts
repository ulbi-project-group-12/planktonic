/** Counts only: BullMQ keeps a job's result in Redis, so it never holds a text. */
export interface AiIndexCounts {
  /** Windows of a channel, blocks of threads and sources of a project that were read. */
  windows: number;
  /** Chunks embedded and stored. */
  embedded: number;
  unchanged: number;
  deleted: number;
  /** Vectors dropped because their text changed meanwhile. */
  stale: number;
  /** Chunks left out by the whole job: their text was refused or got a vector nobody can use. */
  refused: number;
  /** Chunks left out by the whole job: their text changed at every try. */
  unsettled: number;
}

/** The provider gave nothing usable for a whole channel. Final: a retry would pay for it again. */
export class AiIndexNothingStoredError extends Error {
  /** `what`: `channel <id>` or `project <id>`. */
  constructor(what: string, refused: number) {
    super(`AI index: nothing of the ${what} is in the index, chunks left out: ${String(refused)}`);
    this.name = 'AiIndexNothingStoredError';
  }
}

/**
 * A text changed under every try. The job that says so gets another attempt later: the events of
 * those changes may have been dropped because it was waiting (UL-388).
 */
export class AiIndexUnsettledError extends Error {
  constructor(label: string, unsettled: number) {
    super(`AI index: ${label} kept changing, chunks left out: ${String(unsettled)}`);
    this.name = 'AiIndexUnsettledError';
  }
}

/**
 * `PARTIAL`: every window was tried, and the index is not complete: `refused` and `unsettled` chunks
 * are not in it, or a row of another model is. `PAUSED`: there is more to do, the job goes to the
 * back of the queue. `DISABLED`: the admin's switch is off, or the server has no embedding provider;
 * nothing more is sent, but an earlier call of the job may have been. All counts but those two are
 * of the last run when a job was paused or delayed.
 */
export interface AiIndexResult {
  outcome: 'DONE' | 'PARTIAL' | 'SKIPPED' | 'DISABLED' | 'PAUSED';
  counts?: AiIndexCounts;
  /** Of a channel: the threads the whole job has done, each with all its blocks. */
  threads?: number;
  /** Of a project: the sources the whole job has done, by kind. */
  tasks?: number;
  decisions?: number;
  answers?: number;
  /** With `DONE` and `PARTIAL` of a channel: the messages up to this `seq` were read. */
  upToSeq?: string;
}

export interface AiIndexRun {
  data: unknown;
  /** Replaces the job's data, so a later run continues there. Ids, numbers and the model's name only. */
  save: (data: Record<string, string>) => Promise<void>;
  /**
   * Before the last read of the texts of every model call: throws `AiDisabledError` when the admin has switched AI off, and
   * `AiSwitchUnknownError` when that cannot be told. The handler lets the second one through.
   */
  confirmSend: () => Promise<void>;
  /**
   * The same after that read, from memory: a wait here would let the texts change unseen before they
   * are sent.
   */
  confirmSendNow: () => void;
}

/**
 * One kind of `ai.index` job. A handler lets ProviderGateBusyError through: the processor delays
 * the job and runs it again from the start, so it must find what it has already written.
 */
export interface AiIndexJobHandler {
  readonly job: string;
  run(run: AiIndexRun): Promise<AiIndexResult>;
}

/** DI token of every handler; add one here when a new source is indexed. */
export const AI_INDEX_JOBS = Symbol('AI_INDEX_JOBS');

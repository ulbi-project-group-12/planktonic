/** Counts only: BullMQ keeps a job's result in Redis, so it never holds a text. */
export interface AiIndexCounts {
  windows: number;
  /** Chunks embedded and stored. */
  embedded: number;
  unchanged: number;
  deleted: number;
  /** Vectors dropped because their text changed meanwhile. */
  stale: number;
  /** Chunks left out by the whole job: their text was refused or got a vector nobody can use. */
  refused: number;
}

/** The provider gave nothing usable for a whole channel. Final: a retry would pay for it again. */
export class AiIndexNothingStoredError extends Error {
  constructor(channelId: string, refused: number) {
    super(
      `AI index: nothing of the channel ${channelId} is in the index, chunks left out: ${String(refused)}`,
    );
    this.name = 'AiIndexNothingStoredError';
  }
}

/**
 * `PARTIAL`: every window was tried, and `refused` chunks are not in the index. `PAUSED`: there is
 * more to do, the job goes to the back of the queue. `DISABLED`: the admin's switch is off, or the
 * server has no embedding provider. All counts but `refused` are those of the last run when a job
 * was paused or delayed.
 */
export interface AiIndexResult {
  outcome: 'DONE' | 'PARTIAL' | 'SKIPPED' | 'DISABLED' | 'PAUSED';
  counts?: AiIndexCounts;
}

export interface AiIndexRun {
  data: unknown;
  /** Replaces the job's data, so a later run continues there. Ids and numbers only. */
  save: (data: Record<string, string>) => Promise<void>;
  /**
   * Right before every model call: throws `AiDisabledError` when the admin has switched AI off, and
   * `AiSwitchUnknownError` when that cannot be told. The handler lets the second one through.
   */
  confirmSend: () => Promise<void>;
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

import type { AiResult } from '@app/contracts';
import type { OwnDay } from './ai-request-limits.js';
import type { AiRequestRow, AiTokens } from './ai-requests.repository.js';

/** What a handler gets for one run of one request. */
export interface AiHandlerContext {
  request: AiRequestRow;
  /** Aborted on timeout or cancel: pass it to `AiModelChain.chat`. */
  signal: AbortSignal;
  /**
   * When the run is aborted, on the clock of `performance.now()`: pass it to `AiModelChain.chat`, so
   * that a call's own limit leaves room for what the handler did before it.
   */
  deadlineAt: number;
  /**
   * Asks again whether the author may read the request's scope, whether the request is still this
   * run's and, last, whether the switch `ai.enabled` is on; throws when not. Pass it to
   * `AiModelChain.chat` as `beforeSend`, so that nothing reaches the model after access is lost, the
   * request has ended or AI was switched off. Let its error through.
   */
  confirmAccess: () => Promise<void>;
  /**
   * Lets the request in at the provider that is to answer it, and counts it in the day of that one:
   * pass it to `AiModelChain.chat`, and let its error through.
   */
  countIn: (own: OwnDay) => Promise<void>;
  /** The next piece of answer text, a preview for the author (`ai:delta`); never stored. */
  emitDelta(text: string): void;
}

/** Where the texts of a prompt came from: ids only, a fact about the run and not about access. */
export interface AiReadScope {
  channelIds: string[];
  /** The projects of the sources that have no channel. */
  projectIds: string[];
}

/** The result and what it cost: pass on every field the model chain returned next to its `data`. */
export interface AiHandlerOutput extends AiTokens {
  /** Its citations are stored as `NO_ACCESS` pointers; `AiCitationAccess` fills them on a read. */
  result: AiResult;
  /**
   * Of every source in the prompt, cited or not; empty lists when the result holds nothing of any.
   * Stored with the result, which its author sees only while they can read all of it. Without it
   * the result is shown for the scope of one channel only.
   */
  readScope?: AiReadScope;
}

/**
 * One scenario of the assistant (catch-up, Q&A, task drafts, ...), registered by its `kind`. The
 * pipeline around it (claim, access re-check, timeout, cancel, events, storing the outcome) is
 * `AiGenerateProcessor`'s; a handler only reads what the author may read and calls the model. It
 * throws on failure: provider errors as the SDK raised them, the pipeline classifies them.
 */
export interface AiHandler {
  readonly kind: AiRequestRow['kind'];
  run(context: AiHandlerContext): Promise<AiHandlerOutput>;
}

/**
 * The handlers the worker knows, provided by `AiWorkerModule`: a request of a kind without a
 * handler ends `ai.generation_failed`.
 */
export const AI_HANDLERS = Symbol('AI_HANDLERS');

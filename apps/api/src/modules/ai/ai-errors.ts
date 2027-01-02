// Errors of the model clients (UL-382, UL-387). Their messages never carry the prompt, the text to
// embed or the model's answer: a job's failure reason is stored in Redis and may reach a log.
import { APIConnectionError, APIConnectionTimeoutError, APIUserAbortError } from 'openai';
import type { AiRequestErrorCode } from '@app/contracts';
import type { AiTokens } from './ai-requests.repository.js';

/** The worker has no OPENAI_* variables: AI features are off on this server. */
export class AiNotConfiguredError extends Error {
  constructor() {
    super('AI provider is not configured (OPENAI_BASE_URL, OPENAI_API_KEY, AI_CHAT_MODEL)');
    this.name = 'AiNotConfiguredError';
  }
}

/** The own provider of the workspace (UL-950) cannot be used or refused the request. No provider text. */
export class AiOwnProviderError extends Error {
  constructor(readonly code: AiRequestErrorCode) {
    super(`The AI provider of the workspace cannot answer (${code})`);
    this.name = 'AiOwnProviderError';
  }
}

/** The workspace got another AI provider while the call was prepared: nothing was sent. */
export class AiProviderChangedError extends Error {
  constructor() {
    super('The AI provider of the workspace has changed');
    this.name = 'AiProviderChangedError';
  }
}

/**
 * The request has to be counted in another day than the one it was asked in, as its workspace has
 * changed its AI provider since, and that day is full (UL-950). Nothing was sent.
 */
export class AiDayFullError extends Error {
  constructor(readonly code: AiRequestErrorCode) {
    super(`The AI request has no room in the day of its provider (${code})`);
    this.name = 'AiDayFullError';
  }
}

/** The own provider of a workspace is to answer, and the worker has no free place for one. Nothing was sent. */
export class AiOwnSlotBusyError extends Error {
  constructor() {
    super('No free place for a call to the AI provider of a workspace');
    this.name = 'AiOwnSlotBusyError';
  }
}

/** The run did not end after it was stopped, so it was left behind. Nobody knows what it spent. */
export class AiRunStuckError extends APIUserAbortError {}

/** The author lost the right to read the scope after the run started: nothing was sent. */
export class AiAccessLostError extends Error {
  constructor() {
    super('The author can no longer read the scope of the AI request');
    this.name = 'AiAccessLostError';
  }
}

/**
 * What the request was about (the first message of its thread) was deleted. Nothing more is sent.
 * Only for an author who can still read the channel: anybody else gets {@link AiAccessLostError}.
 */
export class AiSourceGoneError extends Error {
  constructor() {
    super('The source of the AI request was deleted');
    this.name = 'AiSourceGoneError';
  }
}

/**
 * The request is no longer this run's: it ended meanwhile (another delivery of the job, a cancel)
 * or runs again elsewhere. Nothing was sent, and the row is not this run's to change.
 */
export class AiRunLostError extends Error {
  constructor() {
    super('The AI request no longer belongs to this run');
    this.name = 'AiRunLostError';
  }
}

/**
 * The model answered, but the work after it failed or ran out of time. The tokens were spent
 * anyway, so the error carries them; never retried, as a second run would be billed again.
 */
export class AiAfterAnswerError extends Error {
  constructor(
    readonly spent: AiTokens,
    options: ErrorOptions,
  ) {
    super('AI request failed after the model had answered', options);
    this.name = 'AiAfterAnswerError';
  }
}

/** The time ran out before anything was sent: a timeout like any other, except that it cost nothing. */
export class AiUnsentTimeoutError extends APIConnectionTimeoutError {}

/**
 * The provider took the request (its 200 came), and then its body broke off or was no JSON. A lost
 * connection like any other, except that the answer may have been written, and paid for.
 */
export class AiAnswerLostError extends APIConnectionError {
  constructor() {
    super({});
  }
}

/** The prompt is over the ceiling (AI_CONTEXT_MAX_TOKENS): a mistake of its handler. Nothing was sent. */
export class AiPromptTooLongError extends Error {
  constructor(tokens: number) {
    super(`The AI prompt is too long: about ${String(tokens)} tokens`);
    this.name = 'AiPromptTooLongError';
  }
}

export type AiResponseProblem = 'empty' | 'truncated' | 'not_json' | 'schema';

/**
 * The model answered, but not with JSON that matches the schema. The tokens were spent anyway,
 * so the error carries them for the budget (UL-386).
 */
export class AiResponseInvalidError extends Error {
  constructor(
    readonly problem: AiResponseProblem,
    readonly model: string,
    readonly tokensIn: number,
    readonly tokensOut: number,
    /** For `schema`: the failing paths and zod codes, never the values. */
    readonly issues: readonly string[] = [],
    /** For `truncated`: what was written did not begin like the JSON asked for. */
    readonly isProse = false,
  ) {
    super(
      `AI response rejected (${problem}) from model ${model}${issues.length > 0 ? `: ${issues.join('; ')}` : ''}`,
    );
    this.name = 'AiResponseInvalidError';
  }
}

/**
 * The database cut the search for sources off at its time limit (UL-1082). Nothing was sent to a
 * model. Not retried by the job: the same search over the same rows would be as slow again at once,
 * so the author asks again (`ai.generation_failed`).
 */
export class AiSearchTimeoutError extends Error {
  constructor() {
    super('The AI search for sources did not finish in its time limit');
    this.name = 'AiSearchTimeoutError';
  }
}

/** The worker has no EMBED_* variables: nothing is embedded on this server. */
export class AiEmbedNotConfiguredError extends Error {
  constructor() {
    super(
      'AI embeddings are not configured (EMBED_BASE_URL, EMBED_API_KEY, AI_EMBED_MODEL, EMBED_DIM)',
    );
    this.name = 'AiEmbedNotConfiguredError';
  }
}

/**
 * The embedding request failed. Made fresh, with no `cause`: the provider's own error may repeat
 * the text it was sent.
 */
export class AiEmbedFailedError extends Error {
  constructor(
    /** The SDK's error class, e.g. `BadRequestError` or `APIConnectionTimeoutError`. */
    readonly kind: string,
    /** The provider's HTTP status; undefined when it did not answer. */
    readonly status: number | undefined,
  ) {
    super(`AI embedding request failed (${kind}, status ${String(status ?? 'none')})`);
    this.name = 'AiEmbedFailedError';
  }
}

export type AiEmbedResponseProblem =
  | 'count'
  | 'index'
  | 'dimension'
  /** Not finite in float4, the type of the column. */
  | 'not_a_number'
  /** Its length is 0 or endless in float4, so its cosine distance to anything is NaN. */
  | 'no_direction';

/** The model answered with vectors that cannot be stored or compared. The tokens were spent anyway. */
export class AiEmbedResponseInvalidError extends Error {
  constructor(
    readonly problem: AiEmbedResponseProblem,
    readonly model: string,
    readonly tokens: number,
    /** The places of the inputs whose own vector was refused; empty when the whole answer is bad. */
    readonly inputs: readonly number[] = [],
    /** The vectors of the other inputs, by place: paid for, and good to store. */
    readonly usable: ReadonlyMap<number, readonly number[]> = new Map(),
  ) {
    super(`AI embedding response rejected (${problem}) from model ${model}`);
    this.name = 'AiEmbedResponseInvalidError';
  }
}

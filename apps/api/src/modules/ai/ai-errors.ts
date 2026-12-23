// Errors of the chat client (UL-382). Their messages never carry the prompt or the model's answer:
// a job's failure reason is stored in Redis and may reach a log.

/** The worker has no OPENAI_* variables: AI features are off on this server. */
export class AiNotConfiguredError extends Error {
  constructor() {
    super('AI provider is not configured (OPENAI_BASE_URL, OPENAI_API_KEY, AI_CHAT_MODEL)');
    this.name = 'AiNotConfiguredError';
  }
}

/** The author lost the right to read the scope after the run started: nothing was sent. */
export class AiAccessLostError extends Error {
  constructor() {
    super('The author can no longer read the scope of the AI request');
    this.name = 'AiAccessLostError';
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
    readonly model: string,
    readonly tokensIn: number,
    readonly tokensOut: number,
    options: ErrorOptions,
  ) {
    super('AI request failed after the model had answered', options);
    this.name = 'AiAfterAnswerError';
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
  ) {
    super(
      `AI response rejected (${problem}) from model ${model}${issues.length > 0 ? `: ${issues.join('; ')}` : ''}`,
    );
    this.name = 'AiResponseInvalidError';
  }
}

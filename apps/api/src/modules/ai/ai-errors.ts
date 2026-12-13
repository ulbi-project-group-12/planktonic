// Errors of the chat client (UL-382). Their messages never carry the prompt or the model's answer:
// a job's failure reason is stored in Redis and may reach a log.

/** The worker has no OPENAI_* variables: AI features are off on this server. */
export class AiNotConfiguredError extends Error {
  constructor() {
    super('AI provider is not configured (OPENAI_BASE_URL, OPENAI_API_KEY, AI_CHAT_MODEL)');
    this.name = 'AiNotConfiguredError';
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

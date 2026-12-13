import { Logger } from '@nestjs/common';
import OpenAI, { APIError } from 'openai';
import type { ChatCompletionCreateParamsNonStreaming } from 'openai/resources/chat/completions';
import { z } from 'zod';
import type { AiEnv } from '../../core/config/worker-env.js';
import { AiNotConfiguredError, AiResponseInvalidError } from './ai-errors.js';

/**
 * Output cap of one answer when the call names none. Free OpenRouter models spend `max_tokens`
 * on reasoning first (lead's test, 2026-12-09): about 3000 leaves room for the JSON itself.
 */
export const AI_DEFAULT_MAX_OUTPUT_TOKENS = 3000;

/** One request's ceiling. The SDK default is 10 minutes, far past any interactive wait. */
export const AI_CHAT_TIMEOUT_MS = 180_000;

export type AiReasoningEffort = 'minimal' | 'low' | 'medium' | 'high';

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AiChatRequest<T> {
  messages: readonly AiChatMessage[];
  /** The answer's shape: sent to the provider as a JSON schema and checked here with zod. */
  schema: z.ZodType<T>;
  /** Names the schema for the provider: letters, digits, `_` and `-`, up to 64. */
  schemaName: string;
  /** The model of this call; AI_CHAT_MODEL when omitted (the admin's chain picks it, UL-548). */
  model?: string;
  maxOutputTokens?: number;
  /** Sent as `reasoning: { effort }` (OpenRouter); omitted when unset. */
  reasoningEffort?: AiReasoningEffort;
  /** Cancels the request (a cancelled AiRequest, UL-384). */
  signal?: AbortSignal;
}

export interface AiChatResult<T> {
  data: T;
  model: string;
  tokensIn: number;
  tokensOut: number;
}

/** What the client needs from the environment; `null` when the worker has no provider. */
export interface AiProviderConfig {
  baseURL: string;
  apiKey: string;
  defaultModel: string;
}

export function aiProviderConfigFromEnv(env: AiEnv): AiProviderConfig | null {
  const { OPENAI_BASE_URL, OPENAI_API_KEY, AI_CHAT_MODEL } = env;
  // validateWorkerEnv already refused a partial set.
  if (OPENAI_BASE_URL === undefined || OPENAI_API_KEY === undefined || AI_CHAT_MODEL === undefined)
    return null;
  return { baseURL: OPENAI_BASE_URL, apiKey: OPENAI_API_KEY, defaultModel: AI_CHAT_MODEL };
}

/**
 * The only way the code calls a chat model (UL-382, architecture §7.1). The provider is whatever
 * OpenAI-compatible endpoint OPENAI_BASE_URL names; nothing here knows which one it is.
 *
 * Logs carry the model, the token counts and the duration, never the prompt or the answer
 * (architecture §7.4, §13). The SDK's own logging is off for the same reason: at debug level it
 * prints request bodies.
 */
export class AiProvider {
  private readonly logger = new Logger(AiProvider.name);
  private readonly client: OpenAI | null;
  private readonly defaultModel: string | null;

  constructor(config: AiProviderConfig | null) {
    this.defaultModel = config?.defaultModel ?? null;
    this.client =
      config === null
        ? null
        : new OpenAI({
            // Explicit values, so the SDK never falls back to its own process.env lookup.
            baseURL: config.baseURL,
            apiKey: config.apiKey,
            organization: null,
            project: null,
            // A 429 or a 5xx goes back to the job, which owns the retry policy (ProviderGate,
            // UL-539): an SDK retry would hold the worker slot while it waits.
            maxRetries: 0,
            timeout: AI_CHAT_TIMEOUT_MS,
            logLevel: 'off',
          });
  }

  /** Whether the worker has a provider at all (AI features are off without one). */
  get configured(): boolean {
    return this.client !== null;
  }

  async chat<T>(request: AiChatRequest<T>): Promise<AiChatResult<T>> {
    if (this.client === null || this.defaultModel === null) throw new AiNotConfiguredError();
    const model = request.model ?? this.defaultModel;
    const startedAt = performance.now();
    const params = {
      model,
      messages: request.messages.map(({ role, content }) => ({ role, content })),
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- every OpenAI-compatible server (OpenRouter, Ollama, vLLM) reads max_tokens; max_completion_tokens is OpenAI's own
      max_tokens: request.maxOutputTokens ?? AI_DEFAULT_MAX_OUTPUT_TOKENS,
      response_format: {
        type: 'json_schema',
        json_schema: { name: request.schemaName, schema: jsonSchemaOf(request.schema) },
      },
      // Not in the SDK's types: OpenRouter's switch for reasoning models, passed through as is.
      ...(request.reasoningEffort === undefined
        ? {}
        : { reasoning: { effort: request.reasoningEffort } }),
    } as ChatCompletionCreateParamsNonStreaming;

    let completion: OpenAI.Chat.Completions.ChatCompletion;
    try {
      completion = await this.client.chat.completions.create(params, { signal: request.signal });
    } catch (error) {
      const status = error instanceof APIError ? String(error.status ?? 'none') : 'none';
      const kind = error instanceof Error ? error.constructor.name : 'unknown';
      this.logger.warn(
        `chat failed model=${model} status=${status} error=${kind} durationMs=${durationSince(startedAt)}`,
      );
      throw error;
    }

    const tokensIn = completion.usage?.prompt_tokens ?? 0;
    const tokensOut = completion.usage?.completion_tokens ?? 0;
    const choice = completion.choices[0];
    const usage = `model=${model} tokensIn=${String(tokensIn)} tokensOut=${String(tokensOut)} durationMs=${durationSince(startedAt)}`;
    const reject = (problem: AiResponseInvalidError['problem'], issues: string[] = []) => {
      this.logger.warn(`chat rejected problem=${problem} ${usage}`);
      return new AiResponseInvalidError(problem, model, tokensIn, tokensOut, issues);
    };

    const content = choice?.message.content;
    if (content === undefined || content === null || content.trim() === '') {
      throw reject(choice?.finish_reason === 'length' ? 'truncated' : 'empty');
    }
    let json: unknown;
    try {
      json = JSON.parse(withoutCodeFence(content));
    } catch {
      throw reject(choice?.finish_reason === 'length' ? 'truncated' : 'not_json');
    }
    // The provider may ignore the schema (not every one supports json_schema): zod decides.
    const parsed = request.schema.safeParse(json);
    if (!parsed.success) {
      throw reject(
        'schema',
        parsed.error.issues.map(
          (issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.code}`,
        ),
      );
    }
    this.logger.log(`chat ok ${usage}`);
    return { data: parsed.data, model, tokensIn, tokensOut };
  }
}

/** The zod schema as a JSON schema for `response_format`, without the `$schema` dialect key. */
function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const json: Record<string, unknown> = { ...z.toJSONSchema(schema) };
  delete json.$schema;
  return json;
}

/** Models without structured output often wrap the JSON in a ```json fence: drop it. */
function withoutCodeFence(content: string): string {
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?\s*```\s*$/i.exec(content);
  return fenced?.[1] ?? content;
}

function durationSince(startedAt: number): string {
  return String(Math.round(performance.now() - startedAt));
}

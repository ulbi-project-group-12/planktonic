import { Logger } from '@nestjs/common';
import OpenAI, { APIConnectionTimeoutError, APIError } from 'openai';
import type { ChatCompletionCreateParamsNonStreaming } from 'openai/resources/chat/completions';
import { z } from 'zod';
import type { AiEnv } from '../../core/config/worker-env.js';
import {
  AI_CONTEXT_MAX_TOKENS,
  AI_OUTPUT_MAX_TOKENS,
  estimateTokens,
} from './ai-context-budget.js';
import {
  AiAnswerLostError,
  AiNotConfiguredError,
  AiPromptTooLongError,
  AiResponseInvalidError,
  AiUnsentTimeoutError,
} from './ai-errors.js';
import {
  AiModelUnavailableError,
  AiTokensSpentError,
  asModelRefusal,
  asProviderThrottle,
  failureInBody,
  field,
  firstChoice,
  isUpstreamThrottle,
} from './ai-failure.js';
import type { AiPriority } from './ai-priority.js';
import type { AiTokens } from './ai-requests.repository.js';
import {
  AI_CHAT_GATE_KEY,
  type AiSharedLimits,
  type ProviderGate,
  ProviderGateBusyError,
} from './provider-gate.js';

/** What a call needs of its gate. */
export type AiCallGate = Pick<ProviderGate, 'acquire' | 'settle' | 'throttled' | 'succeeded'>;

/**
 * Output cap of one answer when the call names none. Free OpenRouter models spend `max_tokens`
 * on reasoning first (lead's test, 2026-12-09): about 3000 leaves room for the JSON itself.
 */
export const AI_DEFAULT_MAX_OUTPUT_TOKENS = 3000;

/**
 * One request's ceiling, its body included. The SDK default is 10 minutes, far past any interactive
 * wait.
 */
export const AI_CHAT_TIMEOUT_MS = 180_000;

export type AiReasoningEffort = 'minimal' | 'low' | 'medium' | 'high';

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AiChatRequest<T> {
  /**
   * A function is asked after `beforeSend`, with no wait between its answer and the send: a prompt
   * that `beforeSend` built from rows it has just read goes out as it is.
   */
  messages: readonly AiChatMessage[] | (() => readonly AiChatMessage[]);
  /** The answer's shape: sent to the provider as a JSON schema and checked here with zod. */
  schema: z.ZodType<T>;
  /** Names the schema for the provider: letters, digits, `_` and `-`, up to 64. */
  schemaName: string;
  /** The priority of the job that asks: background work gets a smaller share of the limits. */
  priority: AiPriority;
  /** The model of this call; AI_CHAT_MODEL when omitted. `AiModelChain` picks it (UL-548). */
  model?: string;
  /**
   * The caller can ask another model: a 429 of this model's upstream is thrown as
   * `AiModelUnavailableError` and does not pause the key. Without it every 429 pauses the key.
   */
  fallback?: boolean;
  /** This call's limit, its body included; AI_CHAT_TIMEOUT_MS when omitted. */
  timeoutMs?: number;
  /** At most AI_OUTPUT_MAX_TOKENS; a higher number is lowered to it. */
  maxOutputTokens?: number;
  /** Sent as `reasoning: { effort }` (OpenRouter); omitted when unset. */
  reasoningEffort?: AiReasoningEffort;
  /** Runs once a slot is taken, right before the request goes out; a throw stops it unsent. */
  beforeSend?: () => Promise<void>;
  /** Cancels the request (a cancelled AiRequest, UL-384). */
  signal?: AbortSignal;
}

export interface AiChatResult<T> extends AiTokens {
  data: T;
  model: string;
}

/** What the client needs from the environment; `null` when the worker has no provider. */
export interface AiProviderConfig {
  baseURL: string;
  apiKey: string;
  defaultModel: string;
  /** Of its gate; `ai.shared_limits` when omitted. */
  limits?: AiSharedLimits | undefined;
  /** How it connects, for an address that is not the operator's (UL-950). */
  fetch?: typeof fetch;
  /** Tests only: a lower ceiling than AI_CHAT_TIMEOUT_MS. */
  timeoutMs?: number;
}

export function aiProviderConfigFromEnv(env: AiEnv): AiProviderConfig | null {
  const { OPENAI_BASE_URL, OPENAI_API_KEY, AI_CHAT_MODEL } = env;
  // validateWorkerEnv already refused a partial set.
  if (OPENAI_BASE_URL === undefined || OPENAI_API_KEY === undefined || AI_CHAT_MODEL === undefined)
    return null;
  return { baseURL: OPENAI_BASE_URL, apiKey: OPENAI_API_KEY, defaultModel: AI_CHAT_MODEL };
}

/**
 * One call to one chat model (UL-382, architecture §7.1); handlers ask `AiModelChain` instead.
 * The provider is whatever OpenAI-compatible endpoint OPENAI_BASE_URL names; nothing here knows
 * which one it is.
 *
 * Every call takes a slot from the {@link ProviderGate} first (UL-539): over the limit, or on the
 * provider's 429, `chat` throws {@link ProviderGateBusyError} and the job waits.
 *
 * Logs carry the model, the token counts and the duration, never the prompt or the answer
 * (architecture §7.4, §13). The SDK's own logging is off for the same reason: at debug level it
 * prints request bodies.
 */
export class AiProvider {
  private readonly logger = new Logger(AiProvider.name);
  private readonly client: OpenAI | null;
  private readonly defaultModel: string | null;
  private readonly timeoutMs: number;
  private readonly limits: AiSharedLimits | undefined;

  constructor(
    config: AiProviderConfig | null,
    private readonly gate: AiCallGate,
    readonly gateKey: string = AI_CHAT_GATE_KEY,
  ) {
    this.defaultModel = config?.defaultModel ?? null;
    this.timeoutMs = config?.timeoutMs ?? AI_CHAT_TIMEOUT_MS;
    this.limits = config?.limits;
    this.client =
      config === null
        ? null
        : new OpenAI({
            // Explicit values, so the SDK never falls back to its own process.env lookup.
            baseURL: config.baseURL,
            apiKey: config.apiKey,
            organization: null,
            project: null,
            // A 429 goes to the provider gate and a 5xx back to the job, which owns the retry
            // policy: an SDK retry would hold the worker slot and skip the gate's count.
            maxRetries: 0,
            timeout: AI_CHAT_TIMEOUT_MS,
            logLevel: 'off',
            fetch: config.fetch,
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
    const jsonSchema = jsonSchemaOf(request.schema);
    const paramsWith = (messages: readonly AiChatMessage[]) =>
      ({
        model,
        messages: messages.map(({ role, content }) => ({ role, content })),
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- every OpenAI-compatible server (OpenRouter, Ollama, vLLM) reads max_tokens; max_completion_tokens is OpenAI's own
        max_tokens: Math.min(
          request.maxOutputTokens ?? AI_DEFAULT_MAX_OUTPUT_TOKENS,
          AI_OUTPUT_MAX_TOKENS,
        ),
        response_format: {
          type: 'json_schema',
          // Strict wants every field in `required`: an optional one is `.nullable()`, never `.optional()`.
          json_schema: { name: request.schemaName, schema: jsonSchema, strict: true },
        },
        // Not in the SDK's types: OpenRouter's switch for reasoning models, passed through as is.
        ...(request.reasoningEffort === undefined
          ? {}
          : { reasoning: { effort: request.reasoningEffort } }),
      }) as ChatCompletionCreateParamsNonStreaming;

    // For the whole call, the wait before it included.
    const limitMs = Math.min(request.timeoutMs ?? this.timeoutMs, this.timeoutMs);
    // The cost of any call without one; named, so that the slot says which day it was taken from.
    const slot = await this.gate.acquire(this.gateKey, request.priority, {
      cost: 1,
      ...(this.limits && { limits: this.limits }),
    });
    if (!slot.allowed) throw new ProviderGateBusyError(slot, this.gateKey);
    let params: ChatCompletionCreateParamsNonStreaming;
    try {
      await request.beforeSend?.();
      // The SDK would end both without a call, but as one that may have been paid for.
      if (request.signal?.aborted) throw new Error('AI run aborted');
      if (performance.now() - startedAt >= limitMs) throw new AiUnsentTimeoutError();
      const { messages } = request;
      const prompt = typeof messages === 'function' ? messages() : messages;
      const size = estimateTokens(prompt.map(({ content }) => content).join(''));
      if (size > AI_CONTEXT_MAX_TOKENS) throw new AiPromptTooLongError(size);
      params = paramsWith(prompt);
    } catch (error) {
      // Nothing was sent, so the call goes back to the day. The minute frees itself.
      await this.gate.settle(this.gateKey, request.priority, -1, slot.day);
      throw error;
    }

    // One limit for the whole call: the SDK's own does not cover the body of an error.
    const deadline = new AbortController();
    const timer = setTimeout(
      () => {
        deadline.abort();
      },
      Math.max(0, limitMs - (performance.now() - startedAt)),
    );
    // Its shape is the server's word only: an empty body is undefined here.
    let completion: OpenAI.Chat.Completions.ChatCompletion | undefined;
    let failedIn200 = false;
    try {
      completion = await this.client.chat.completions.create(params, {
        signal: request.signal
          ? AbortSignal.any([request.signal, deadline.signal])
          : deadline.signal,
      });
      const failure = failureInBody(completion);
      failedIn200 = failure !== null;
      if (failure) throw failure;
    } catch (caught) {
      const error = failureOf(caught, request.signal, deadline.signal);
      const { tokensIn, tokensOut } = tokensOf(completion);
      const withTokens = (cause: unknown) =>
        tokensIn + tokensOut === 0
          ? cause
          : new AiTokensSpentError(model, tokensIn, tokensOut, { cause });
      const status = error instanceof APIError ? String(error.status ?? 'none') : 'none';
      const kind = error instanceof Error ? error.constructor.name : 'unknown';
      this.logger.warn(
        `chat failed model=${model} status=${status} error=${kind} tokensIn=${String(tokensIn)} tokensOut=${String(tokensOut)} durationMs=${durationSince(startedAt)}`,
      );
      const throttle = asProviderThrottle(error);
      if (throttle === null) throw withTokens(asModelRefusal(error, model) ?? error);
      // After a 200 it can only be the upstream's: our key was let through.
      if (request.fallback === true && (failedIn200 || isUpstreamThrottle(error))) {
        throw withTokens(new AiModelUnavailableError(model, throttle.retryAfterMs));
      }
      const retryInMs = await this.gate.throttled(this.gateKey, throttle.retryAfterMs);
      throw withTokens(new ProviderGateBusyError({ reason: 'cooldown', retryInMs }, this.gateKey));
    } finally {
      clearTimeout(timer);
    }
    await this.gate.succeeded(this.gateKey);

    const { tokensIn, tokensOut } = tokensOf(completion);
    const choice = firstChoice(completion);
    const cutOff = field(choice, 'finish_reason') === 'length';
    const usage = `model=${model} tokensIn=${String(tokensIn)} tokensOut=${String(tokensOut)} durationMs=${durationSince(startedAt)}`;
    const content = textOf(field(field(choice, 'message'), 'content'));
    const reject = (problem: AiResponseInvalidError['problem'], issues: string[] = []) => {
      this.logger.warn(`chat rejected problem=${problem} ${usage}`);
      const isProse = problem === 'truncated' && !beginsLikeJson(content);
      return new AiResponseInvalidError(problem, model, tokensIn, tokensOut, issues, isProse);
    };

    if (content.trim() === '') {
      throw reject(cutOff ? 'truncated' : 'empty');
    }
    let json: unknown;
    try {
      json = JSON.parse(withoutCodeFence(content));
    } catch {
      throw reject(cutOff ? 'truncated' : 'not_json');
    }
    // The provider may ignore the schema (not every one supports json_schema): zod decides.
    const parsed = request.schema.safeParse(json);
    if (!parsed.success) {
      throw reject(
        'schema',
        parsed.error.issues.map((issue) => describeIssue(issue, propertyNamesOf(jsonSchema))),
      );
    }
    this.logger.log(`chat ok ${usage}`);
    return { data: parsed.data, model, tokensIn, tokensOut };
  }
}

/** What `create` threw, by its real cause: the SDK names neither our limit nor a broken body. */
function failureOf(
  caught: unknown,
  signal: AbortSignal | undefined,
  deadline: AbortSignal,
): unknown {
  if (signal?.aborted) return caught;
  // The status came before the limit; only the body of the error did not.
  if (caught instanceof APIError && typeof caught.status === 'number') return caught;
  if (deadline.aborted) return new APIConnectionTimeoutError();
  // The SDK lets what breaks in the body of a 200 through as it is: undici's TypeError, or the
  // SyntaxError of a body cut short. No cause: it may quote the answer.
  return caught instanceof APIError ? caught : new AiAnswerLostError();
}

/**
 * The text of an answer. The SDK knows a string only, but OpenRouter's schema also allows a list of
 * parts: their texts joined. Anything else is no text, so an empty answer.
 */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as unknown[])
    .map((part) => field(part, 'text'))
    .filter((text) => typeof text === 'string')
    .join('');
}

function tokensOf(completion: unknown): { tokensIn: number; tokensOut: number } {
  const usage = field(completion, 'usage');
  const count = (name: string) => {
    const value = field(usage, name);
    return typeof value === 'number' ? value : 0;
  };
  return { tokensIn: count('prompt_tokens'), tokensOut: count('completion_tokens') };
}

/** The zod schema as a JSON schema for `response_format`, without the `$schema` dialect key. */
function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const json: Record<string, unknown> = { ...z.toJSONSchema(schema) };
  delete json.$schema;
  return json;
}

/** Every property name the schema itself declares, at any depth. */
function propertyNamesOf(schema: unknown, names = new Set<string>()): Set<string> {
  if (Array.isArray(schema)) {
    for (const item of schema as unknown[]) propertyNamesOf(item, names);
  } else if (typeof schema === 'object' && schema !== null) {
    for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
      if (key === 'properties' && typeof value === 'object' && value !== null) {
        for (const name of Object.keys(value)) names.add(name);
      }
      propertyNamesOf(value, names);
    }
  }
  return names;
}

/**
 * The failing path and zod code of one issue. A path segment the schema does not declare (a
 * record key) comes from the model's answer, so it is masked: the error must not carry answer text.
 */
function describeIssue(issue: z.core.$ZodIssue, declared: ReadonlySet<string>): string {
  const path = issue.path
    .map((segment) =>
      typeof segment === 'number' || (typeof segment === 'string' && declared.has(segment))
        ? String(segment)
        : '*',
    )
    .join('.');
  return `${path || '(root)'}: ${issue.code}`;
}

/**
 * Models without structured output often wrap the JSON in a ```json fence: drop it. Plain string
 * checks, no backtracking regex: an unclosed fence costs linear time and is parsed as is.
 */
function withoutCodeFence(content: string): string {
  const trimmed = content.trim();
  if (!trimmed.startsWith('```') || !trimmed.endsWith('```') || trimmed.length < 6) return content;
  const firstLineEnd = trimmed.indexOf('\n');
  if (firstLineEnd === -1) return content;
  const info = trimmed.slice(3, firstLineEnd).trim().toLowerCase();
  if (info !== '' && info !== 'json') return content;
  return trimmed.slice(firstLineEnd + 1, -3);
}

/**
 * Whether an answer that was cut off could have become the JSON object asked for, bare or in a fence
 * that {@link withoutCodeFence} drops: nothing was written yet, or only its beginning.
 */
function beginsLikeJson(content: string): boolean {
  const text = content.trimStart();
  if ('```'.startsWith(text)) return true;
  if (!text.startsWith('```')) return text.startsWith('{');
  const firstLineEnd = text.indexOf('\n');
  if (firstLineEnd === -1) return 'json'.startsWith(text.slice(3).trim().toLowerCase());
  const info = text.slice(3, firstLineEnd).trim().toLowerCase();
  const body = text.slice(firstLineEnd + 1).trimStart();
  return (info === '' || info === 'json') && (body === '' || body.startsWith('{'));
}

function durationSince(startedAt: number): string {
  return String(Math.round(performance.now() - startedAt));
}

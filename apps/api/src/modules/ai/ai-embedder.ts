import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import OpenAI, { APIError } from 'openai';
import { AI_CHUNK_DIM, type EmbedEnv } from '../../core/config/worker-env.js';
import {
  AiEmbedFailedError,
  AiEmbedNotConfiguredError,
  type AiEmbedResponseProblem,
  AiEmbedResponseInvalidError,
} from './ai-errors.js';
import { asProviderThrottle } from './ai-failure.js';
import type { AiPriority } from './ai-priority.js';
import {
  AI_BACKGROUND_DAY_SHARE,
  AI_EMBED_GATE_KEY,
  type AiSharedLimits,
  type ProviderGate,
  ProviderGateBusyError,
} from './provider-gate.js';

/** The longest text of one input (string length). bge-m3 reads 8192 tokens, so it always fits. */
export const AI_EMBED_MAX_INPUT_CHARS = 4_000;

/** One request's ceiling, its body included: a batch of short texts takes seconds. */
export const AI_EMBED_TIMEOUT_MS = 60_000;

/**
 * The highest usage an answer may report: this many times the estimate, plus a fixed part for short
 * texts. A number above it is a mistake of the server: counted as is, it would close the key until
 * midnight for nothing.
 */
const USAGE_CAP_FACTOR = 10;
const USAGE_CAP_EXTRA_TOKENS = 100;

export interface AiEmbedRequest {
  /** At most `batchSize` texts of up to AI_EMBED_MAX_INPUT_CHARS each. */
  inputs: readonly string[];
  /** The priority of the job that asks: background work leaves a part of the limits to people. */
  priority: AiPriority;
  /** Runs once a slot is taken, right before the request goes out; a throw stops it unsent. */
  beforeSend?: () => Promise<void>;
  signal?: AbortSignal;
}

export interface AiEmbedResult {
  /** One vector of AI_CHUNK_DIM numbers, finite in float4, per input, in the order of the inputs. */
  vectors: number[][];
  /** As `AiEmbedder.model`: a search compares only rows of this one. */
  model: string;
  tokens: number;
}

/** What the client needs from the environment; `null` when the worker has no embedding provider. */
export interface AiEmbedderConfig {
  baseURL: string;
  apiKey: string;
  model: string;
  batchSize: number;
  /** `rpd` is in tokens. */
  limits: AiSharedLimits;
  /** Tests only; AI_EMBED_TIMEOUT_MS otherwise. */
  timeoutMs?: number;
}

export function aiEmbedderConfigFromEnv(env: EmbedEnv): AiEmbedderConfig | null {
  const { EMBED_BASE_URL, EMBED_API_KEY, AI_EMBED_MODEL } = env;
  // validateWorkerEnv already refused a partial set.
  if (EMBED_BASE_URL === undefined || EMBED_API_KEY === undefined || AI_EMBED_MODEL === undefined)
    return null;
  return {
    baseURL: EMBED_BASE_URL,
    apiKey: EMBED_API_KEY,
    model: AI_EMBED_MODEL,
    batchSize: env.AI_EMBED_BATCH_SIZE,
    limits: {
      rpm: env.AI_SHARED_EMBED_RPM,
      rpd: env.AI_SHARED_EMBED_TPD,
      backgroundShare: AI_BACKGROUND_DAY_SHARE,
    },
  };
}

/**
 * What rows of `ai_chunks` name as their model: the provider's name for it and a short hash of the
 * endpoint. Another endpoint may give vectors of another space under the same name, and those must
 * neither count as indexed nor be compared. The key of the endpoint is no part of it.
 */
export function storedModelName({ model, baseURL }: { model: string; baseURL: string }): string {
  const { origin, pathname } = new URL(baseURL);
  const endpoint = createHash('sha256').update(`${origin}${pathname.replace(/\/+$/, '')}`);
  return `${model}@${endpoint.digest('hex').slice(0, 12)}`;
}

/** No tokenizer here: two characters per token is a rough guess, corrected by the real usage. */
export function estimateEmbedTokens(inputs: readonly string[]): number {
  const chars = inputs.reduce((total, input) => total + input.length, 0);
  return Math.max(1, Math.ceil(chars / 2));
}

/**
 * The only way the code calls an embedding model (UL-387): any OpenAI-compatible endpoint, set up
 * apart from the chat model. Like `AiProvider`, every call takes a slot from the
 * {@link ProviderGate} first and a 429 comes back as {@link ProviderGateBusyError}.
 *
 * The texts are people's messages: no log line and no error of this class carries any of them.
 */
export class AiEmbedder {
  private readonly logger = new Logger(AiEmbedder.name);
  private readonly client: OpenAI | null;
  /** What every vector is stored and searched under, see `storedModelName`; null without a provider. */
  readonly model: string | null;

  constructor(
    private readonly config: AiEmbedderConfig | null,
    private readonly gate: ProviderGate,
  ) {
    this.model = config === null ? null : storedModelName(config);
    this.client =
      config === null
        ? null
        : new OpenAI({
            // The same choices as in AiProvider, for the same reasons.
            baseURL: config.baseURL,
            apiKey: config.apiKey,
            organization: null,
            project: null,
            maxRetries: 0,
            logLevel: 'off',
          });
  }

  /** Whether the worker has an embedding provider at all. */
  get configured(): boolean {
    return this.client !== null;
  }

  /** The most inputs of one call. */
  get batchSize(): number {
    return this.config?.batchSize ?? 1;
  }

  async embed({ inputs, priority, beforeSend, signal }: AiEmbedRequest): Promise<AiEmbedResult> {
    if (this.client === null || this.config === null || this.model === null)
      throw new AiEmbedNotConfiguredError();
    const { model, batchSize, limits } = this.config;
    // A larger call could cost more than a whole day allows and wait for ever.
    if (
      inputs.length === 0 ||
      inputs.length > batchSize ||
      inputs.some((input) => input.length > AI_EMBED_MAX_INPUT_CHARS)
    ) {
      throw new RangeError(
        `embed takes 1 to ${String(batchSize)} inputs of at most ${String(AI_EMBED_MAX_INPUT_CHARS)} characters`,
      );
    }
    const startedAt = performance.now();
    const estimate = estimateEmbedTokens(inputs);
    const slot = await this.gate.acquire(AI_EMBED_GATE_KEY, priority, { limits, cost: estimate });
    if (!slot.allowed) throw new ProviderGateBusyError(slot, AI_EMBED_GATE_KEY);
    try {
      await beforeSend?.();
    } catch (error) {
      // Nothing was sent, so the tokens go back to the day.
      await this.gate.settle(AI_EMBED_GATE_KEY, priority, -estimate, slot.day);
      throw error;
    }

    const call = `model=${model} inputs=${String(inputs.length)}`;
    // One limit for the whole call, a body that never comes included.
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort();
    }, this.config.timeoutMs ?? AI_EMBED_TIMEOUT_MS);
    let response: unknown;
    try {
      response = await this.client.embeddings.create(
        // The SDK asks for base64 when no format is named, which not every server knows.
        { model, input: [...inputs], encoding_format: 'float' },
        { signal: signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal },
      );
    } catch (error) {
      const status = error instanceof APIError ? (error as { status?: number }).status : undefined;
      const kind = failureKind(error, deadline.signal);
      this.logger.warn(
        `embed failed ${call} status=${String(status ?? 'none')} error=${kind} durationMs=${durationSince(startedAt)}`,
      );
      const throttle = asProviderThrottle(error);
      if (throttle === null) throw new AiEmbedFailedError(kind, status);
      const retryInMs = await this.gate.throttled(AI_EMBED_GATE_KEY, throttle.retryAfterMs);
      throw new ProviderGateBusyError({ reason: 'cooldown', retryInMs }, AI_EMBED_GATE_KEY);
    } finally {
      clearTimeout(timer);
    }
    await this.gate.succeeded(AI_EMBED_GATE_KEY);

    const { used, discarded } = reportedTokens(response, estimate);
    if (discarded.length > 0) {
      this.logger.warn(
        `embed usage discarded ${call} reported=${discarded.join(',')} estimate=${String(estimate)}`,
      );
    }
    const tokens = used ?? estimate;
    await this.gate.settle(AI_EMBED_GATE_KEY, priority, tokens - estimate, slot.day);

    const vectors = readVectors(response, inputs.length);
    const usage = `${call} tokens=${String(tokens)} durationMs=${durationSince(startedAt)}`;
    if (!Array.isArray(vectors)) {
      const { problem, inputs: refused, usable } = vectors;
      this.logger.warn(`embed rejected problem=${problem} ${usage}`);
      throw new AiEmbedResponseInvalidError(problem, model, tokens, refused, usable);
    }
    this.logger.log(`embed ok ${usage}`);
    return { vectors, model: this.model, tokens };
  }
}

/** The SDK gets the time limit as a signal, so it would name it a cancel by the caller. */
function failureKind(error: unknown, deadline: AbortSignal): string {
  if (deadline.aborted) return 'APIConnectionTimeoutError';
  return error instanceof Error ? error.constructor.name : 'unknown';
}

/** A property of a value the server sent: its shape is not trusted. */
function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

/** What the provider counted, and the numbers it reported that cannot be right. */
function reportedTokens(
  response: unknown,
  estimate: number,
): { used?: number; discarded: number[] } {
  const highest = estimate * USAGE_CAP_FACTOR + USAGE_CAP_EXTRA_TOKENS;
  const usage = field(response, 'usage');
  const discarded: number[] = [];
  for (const value of [field(usage, 'prompt_tokens'), field(usage, 'total_tokens')]) {
    if (typeof value !== 'number') continue;
    if (Number.isSafeInteger(value) && value > 0 && value <= highest)
      return { used: value, discarded };
    discarded.push(value);
  }
  return { discarded };
}

/** The vectors in the order of the inputs, or why the answer cannot be used. */
function readVectors(
  response: unknown,
  count: number,
):
  | number[][]
  | { problem: AiEmbedResponseProblem; inputs?: number[]; usable?: Map<number, number[]> } {
  const items = field(response, 'data');
  if (!Array.isArray(items) || items.length !== count) return { problem: 'count' };
  const byIndex = new Map<number, unknown>();
  for (const item of items as unknown[]) {
    const index = field(item, 'index');
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= count)
      return { problem: 'index' };
    byIndex.set(index, field(item, 'embedding'));
  }
  // `count` items on fewer places: some input has two vectors and another one none.
  if (byIndex.size !== count) return { problem: 'index' };

  const usable = new Map<number, number[]>();
  // These two depend on the text, so the caller learns which ones: the rest can go without them.
  const refused: number[] = [];
  let problem: AiEmbedResponseProblem | undefined;
  for (let index = 0; index < count; index += 1) {
    const vector = byIndex.get(index);
    if (!Array.isArray(vector) || vector.length !== AI_CHUNK_DIM) return { problem: 'dimension' };
    const bad = vectorProblem(vector);
    if (bad === undefined) {
      usable.set(index, vector as number[]);
    } else {
      problem ??= bad;
      refused.push(index);
    }
  }
  return problem === undefined ? [...usable.values()] : { problem, inputs: refused, usable };
}

function vectorProblem(vector: unknown[]): 'not_a_number' | 'no_direction' | undefined {
  if (!vector.every(isFloat4)) return 'not_a_number';
  return hasDirection(vector as number[]) ? undefined : 'no_direction';
}

/** The column holds float4: a number that is finite here may still be too large for it. */
function isFloat4(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(Math.fround(value));
}

/** pgvector sums the squares in float4 as well, where tiny ones become 0 and huge ones infinite. */
function hasDirection(vector: readonly number[]): boolean {
  let squares = 0;
  for (const value of vector) {
    const stored = Math.fround(value);
    squares = Math.fround(squares + Math.fround(stored * stored));
  }
  return squares > 0 && Number.isFinite(squares);
}

function durationSince(startedAt: number): string {
  return String(Math.round(performance.now() - startedAt));
}

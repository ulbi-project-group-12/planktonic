import { Injectable, Logger } from '@nestjs/common';
import { AiResponseInvalidError, AiRunLostError } from './ai-errors.js';
import {
  type AiModelFailure,
  AiModelUnavailableError,
  AiTokensSpentError,
  classifyModelFailure,
  spentTokens,
} from './ai-failure.js';
import { AiModelBreaker, type BreakerPass, type BreakerState } from './ai-model-breaker.js';
import { AiModelChainRepository, type ChainModel } from './ai-model-chain.repository.js';
import {
  AI_GENERATION_TIMEOUT_MS,
  AI_PRIORITY,
  AI_QUEUE_MAX_WAIT_MS,
  type AiPriority,
} from './ai-priority.js';
import { type AiChatRequest, type AiChatResult, AiProvider } from './ai-provider.js';
import type { AiTokens } from './ai-requests.repository.js';
import { AI_CHAT_GATE_KEY, ProviderGateBusyError } from './provider-gate.js';
import { untilAborted } from './until-aborted.js';

/** Models one job may ask: each try takes a slot of the shared minute limit. */
export const AI_CHAIN_MAX_MODELS = 3;

/** A run with less time left than this asks no further model: it would end in a timeout. */
export const AI_CHAIN_MIN_TIME_MS = 60_000;

/** How long after it was asked for a request may still wait for overloaded models. */
export const AI_CHAIN_MAX_WAIT_MS = 30 * 60_000;

const MIN_WAIT_MS = 1_000;
/** A cancel moves the row first and then tells the worker: how long to wait for that message. */
const CANCEL_GRACE_MS = 2_000;

export type AiChainRequest<T> = Omit<AiChatRequest<T>, 'model' | 'fallback' | 'beforeSend'> & {
  /**
   * Required: the last check of access and of the switch `ai.enabled` before each model is asked. A
   * handler passes its `confirmAccess`.
   */
  beforeSend: () => Promise<void>;
  /** When the user asked (`AiRequest.createdAt`): bounds the wait for overloaded models. */
  askedAt: Date;
};

interface Candidate {
  model: ChainModel;
  pass: BreakerPass;
}

type Attempt<T> =
  { answer: AiChatResult<T> } | { answer: null; error: unknown; failure: AiModelFailure };

/** The failures another model may cure. A timeout is not one: the run has no time left for it. */
const NEXT_MODEL: ReadonlySet<AiModelFailure> = new Set([
  'upstream_throttled',
  'unavailable',
  'bad_answer',
]);

/**
 * What a handler calls to get an answer (UL-548): the models an admin switched on, in their order,
 * until one answers. {@link AiProvider} makes each single call.
 *
 * - The model's upstream is overloaded, the model is down or the route to it is: the next model,
 *   in the same job. {@link AiModelBreaker} remembers it, so later jobs skip the model for a while.
 * - An answer that is not the JSON we asked for: one more try, on the next model.
 * - Every model asked is overloaded upstream: the job waits for the first breaker to end, as it
 *   does for our key's limit, but not for ever ({@link AI_CHAIN_MAX_WAIT_MS}).
 * - Anything else ends the call at once. Our own key's limit is one of these: it is shared by all
 *   models, so the job waits ({@link ProviderGateBusyError}).
 *
 * With no model switched on, the call goes to AI_CHAT_MODEL alone, without a breaker.
 */
@Injectable()
export class AiModelChain {
  private readonly logger = new Logger(AiModelChain.name);

  constructor(
    private readonly provider: AiProvider,
    private readonly repository: AiModelChainRepository,
    private readonly breaker: AiModelBreaker,
  ) {}

  /**
   * The answer, the model that gave it, and the tokens of every try together. `provider` other
   * than the shared one (a workspace's own, UL-537) gets one call and no fallback: its text must
   * not reach the shared provider.
   */
  async chat<T>(
    { askedAt, ...request }: AiChainRequest<T>,
    provider: AiProvider = this.provider,
  ): Promise<AiChatResult<T>> {
    if (provider.gateKey !== AI_CHAT_GATE_KEY) return provider.chat(request);
    // Read per call: an admin's switch applies to the next request.
    const models = await this.repository.list();
    if (models.length === 0) return provider.chat(request);

    const startedAt = performance.now();
    const spent: AiTokens = { model: null, tokensIn: 0, tokensOut: 0 };
    let tries = 0;
    let answeredBadly = false;
    let onlyThrottled = true;
    let last: unknown;
    for await (const candidate of this.candidates(models)) {
      const attempt = await this.attempt(provider, request, candidate);
      if (attempt.answer) {
        const { answer } = attempt;
        return {
          ...answer,
          tokensIn: spent.tokensIn + answer.tokensIn,
          tokensOut: spent.tokensOut + answer.tokensOut,
        };
      }
      const { error, failure } = attempt;
      // No slot for another model: the failure before it decides. Waiting for a slot would start
      // the job again at the first model, and pay for the same bad answer again.
      if (tries > 0 && error instanceof ProviderGateBusyError && !request.signal?.aborted) break;
      const { model, tokensIn, tokensOut } = spentTokens(error);
      last = await withEarlierTokens(error, spent, request.signal);
      spent.model = model ?? spent.model;
      spent.tokensIn += tokensIn;
      spent.tokensOut += tokensOut;
      tries += 1;
      onlyThrottled &&= failure === 'upstream_throttled';
      const timeLeft = AI_GENERATION_TIMEOUT_MS - (performance.now() - startedAt);
      if (answeredBadly || tries === AI_CHAIN_MAX_MODELS || !NEXT_MODEL.has(failure)) break;
      if (timeLeft < AI_CHAIN_MIN_TIME_MS) break;
      answeredBadly = failure === 'bad_answer';
    }
    if (onlyThrottled) await this.waitForModel(models, askedAt, request.priority);
    throw last;
  }

  /**
   * Sends the job back to the queue until a model may be free. Returns when it has waited long
   * enough, or when Redis cannot say how long: the failure then counts as any other.
   */
  private async waitForModel(
    models: readonly ChainModel[],
    askedAt: Date,
    priority: AiPriority,
  ): Promise<void> {
    // The processor wakes an interactive job no later than its queue limit: past it, a wait would
    // be no wait at all.
    const maxWaitMs =
      priority === AI_PRIORITY.INTERACTIVE ? AI_QUEUE_MAX_WAIT_MS : AI_CHAIN_MAX_WAIT_MS;
    const leftMs = askedAt.getTime() + maxWaitMs - Date.now();
    if (leftMs <= 0) return;
    const freeInMs = await this.breaker.nextFreeIn(models);
    if (freeInMs === undefined) return;
    const retryInMs = Math.min(Math.max(freeInMs, MIN_WAIT_MS), leftMs);
    throw new ProviderGateBusyError({ reason: 'cooldown', retryInMs });
  }

  /**
   * The models that may be tried now, in order. A breaker is asked only when its model's turn
   * comes, so a probe is never taken for a model that is not called. When every model is held
   * back, the first one is tried anyway.
   */
  private async *candidates(models: readonly ChainModel[]): AsyncGenerator<Candidate> {
    let any = false;
    let redis = true;
    for (const model of models) {
      // Without Redis one failed question is enough for this call.
      const pass: BreakerPass = redis ? await this.breaker.enter(model) : { state: 'unknown' };
      redis = pass.state !== 'unknown';
      if (pass.state === 'open') continue;
      any = true;
      yield { model, pass };
    }
    const first = models[0];
    if (!any && first) yield { model: first, pass: { state: 'open' } };
  }

  /** One model, its outcome given to its breaker. */
  private async attempt<T>(
    provider: AiProvider,
    request: Omit<AiChainRequest<T>, 'askedAt'>,
    { model, pass }: Candidate,
  ): Promise<Attempt<T>> {
    const startedAt = performance.now();
    const log = (outcome: string, status: string, breaker: BreakerState | BreakerPass['state']) => {
      const durationMs = String(Math.round(performance.now() - startedAt));
      this.logger.log(
        `chain model=${model.modelId} outcome=${outcome} status=${status} breaker=${breaker} durationMs=${durationMs}`,
      );
    };

    let answer: AiChatResult<T>;
    try {
      // Cancelled or out of time since the last try: do not spend a slot.
      if (request.signal?.aborted) throw new Error('AI run aborted');
      answer = await provider.chat({ ...request, model: model.modelId, fallback: true });
    } catch (error) {
      // A call we stopped ourselves says nothing about the model.
      const failure = request.signal?.aborted ? 'other' : classifyModelFailure(error);
      let state: BreakerPass['state'] = pass.state;
      if (failure === 'bad_answer' || failure === 'other') {
        await this.breaker.release(model, pass);
      } else {
        state = await this.breaker.failed(model, pass, {
          upstream: failure === 'upstream_throttled',
          retryAfterMs: error instanceof AiModelUnavailableError ? error.retryAfterMs : undefined,
        });
      }
      log(failure, statusOf(error), state);
      return { answer: null, error, failure };
    }
    log('ok', '200', await this.breaker.succeeded(model, pass));
    return { answer };
  }
}

/** `error`, carrying the tokens of the tries before it as well as its own. */
async function withEarlierTokens(
  error: unknown,
  earlier: Readonly<AiTokens>,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  if (earlier.tokensIn === 0 && earlier.tokensOut === 0) return error;
  if (error instanceof AiResponseInvalidError) {
    return new AiResponseInvalidError(
      error.problem,
      error.model,
      earlier.tokensIn + error.tokensIn,
      earlier.tokensOut + error.tokensOut,
      error.issues,
    );
  }
  // The row is no longer this run's. If a cancel took it, its message is on the way, and the
  // processor then stores the tokens; otherwise nothing of the row may be touched.
  if (error instanceof AiRunLostError && !(await abortsSoon(signal))) return error;
  return new AiTokensSpentError(earlier.model, earlier.tokensIn, earlier.tokensOut, {
    cause: error,
  });
}

async function abortsSoon(signal: AbortSignal | undefined): Promise<boolean> {
  if (signal === undefined) return false;
  const grace = new Promise<void>((resolve) => {
    setTimeout(resolve, CANCEL_GRACE_MS);
  });
  await untilAborted(signal, grace).catch(() => undefined);
  return signal.aborted;
}

function statusOf(error: unknown): string {
  if (error instanceof AiResponseInvalidError) return '200';
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? String(status) : 'none';
}

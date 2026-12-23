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
import { type AiChatRequest, type AiChatResult, AiProvider } from './ai-provider.js';
import type { AiTokens } from './ai-requests.repository.js';
import { AI_CHAT_GATE_KEY, ProviderGateBusyError } from './provider-gate.js';

/** Models one job may ask: each try takes a slot of the shared minute limit. */
export const AI_CHAIN_MAX_MODELS = 3;

export type AiChainRequest<T> = Omit<AiChatRequest<T>, 'model' | 'fallback'>;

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
    request: AiChainRequest<T>,
    provider: AiProvider = this.provider,
  ): Promise<AiChatResult<T>> {
    if (provider.gateKey !== AI_CHAT_GATE_KEY) return provider.chat(request);
    // Read per call: an admin's switch applies to the next request.
    const models = await this.repository.list();
    if (models.length === 0) return provider.chat(request);

    const spent: AiTokens = { model: null, tokensIn: 0, tokensOut: 0 };
    let tries = 0;
    let answeredBadly = false;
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
      const { model, tokensIn, tokensOut } = spentTokens(attempt.error);
      last = withEarlierTokens(attempt.error, spent, request.signal);
      spent.model = model ?? spent.model;
      spent.tokensIn += tokensIn;
      spent.tokensOut += tokensOut;
      tries += 1;
      if (answeredBadly || tries === AI_CHAIN_MAX_MODELS || !NEXT_MODEL.has(attempt.failure)) break;
      answeredBadly = attempt.failure === 'bad_answer';
    }
    throw last;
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
    request: AiChainRequest<T>,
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
function withEarlierTokens(
  error: unknown,
  earlier: Readonly<AiTokens>,
  signal: AbortSignal | undefined,
): unknown {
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
  // The processor tells these two by their class: the job waits, or the row is not its own.
  if (error instanceof AiRunLostError) return error;
  if (error instanceof ProviderGateBusyError && !signal?.aborted) return error;
  return new AiTokensSpentError(earlier.model, earlier.tokensIn, earlier.tokensOut, {
    cause: error,
  });
}

function statusOf(error: unknown): string {
  if (error instanceof AiResponseInvalidError) return '200';
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? String(status) : 'none';
}

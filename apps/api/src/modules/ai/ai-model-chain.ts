import { Injectable, Logger } from '@nestjs/common';
import {
  AiProviderChangedError,
  AiResponseInvalidError,
  AiUnsentTimeoutError,
} from './ai-errors.js';
import {
  type AiModelFailure,
  AiModelUnavailableError,
  AiTokensSpentError,
  classifyModelFailure,
  isUnmetered,
  rootOf,
  spentTokens,
} from './ai-failure.js';
import { AiModelBreaker, type BreakerPass, type BreakerState } from './ai-model-breaker.js';
import { AiModelChainRepository, type ChainModel } from './ai-model-chain.repository.js';
import { AiOwnProviders } from './ai-own-provider.js';
import { AI_PRIORITY, AI_QUEUE_MAX_WAIT_MS } from './ai-priority.js';
import {
  AI_CHAT_TIMEOUT_MS,
  type AiChatRequest,
  type AiChatResult,
  AiProvider,
} from './ai-provider.js';
import type { OwnDay } from './ai-request-limits.js';
import type { AiTokens } from './ai-requests.repository.js';
import { ProviderGateBusyError } from './provider-gate.js';
import { untilAborted } from './until-aborted.js';

/** Models one call of `chat` may ask: each try takes a slot of the shared minute limit. */
export const AI_CHAIN_MAX_MODELS = 3;

/** A run with less time left than this asks no further model: it would end in a timeout. */
export const AI_CHAIN_MIN_TIME_MS = 60_000;

/** How long after it was asked for a request may still wait for overloaded models. */
export const AI_CHAIN_MAX_WAIT_MS = 30 * 60_000;

/** Kept of the run's time after the last call, to store how it ended. */
export const AI_CHAIN_RESERVE_MS = 10_000;

/** How often one call may find that the workspace has just changed its provider. */
const MAX_CHANGES = 3;

const MIN_WAIT_MS = 1_000;
/** How long to wait for the job that is trying the only model left: its call may take minutes. */
const PROBE_WAIT_MS = 10_000;

export type AiChainRequest<T> = Omit<
  AiChatRequest<T>,
  'model' | 'fallback' | 'timeoutMs' | 'beforeSend'
> & {
  /** Whose text it is: its own provider answers when it has one that is switched on (UL-950). */
  workspaceId: string;
  /**
   * Required: the last check of access and of the switch `ai.enabled` before each model is asked. A
   * handler passes its `confirmAccess`.
   */
  beforeSend: () => Promise<void>;
  /**
   * Counts the request in the day of the provider that is to answer, before it is asked; throws when
   * that day is full (`countInDay`) or the worker has no free place for an own provider. A handler
   * passes the one of its context.
   */
  countIn: (own: OwnDay) => Promise<void>;
  /** When the user asked (`AiRequest.createdAt`): bounds the wait for overloaded models. */
  askedAt: Date;
  /** When the run ends (`AiHandlerContext.deadlineAt`): bounds each call. */
  deadlineAt: number;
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
  'gone',
  'moderated',
  'bad_answer',
]);

/** What keeps a model from being asked in its turn. */
const HELD: ReadonlySet<BreakerPass['state']> = new Set(['open', 'gone', 'busy', 'forced']);

/**
 * The one way to an answer for everything that asks a chat model. A workspace with an own provider that
 * is switched on gets one call to it and no fallback: its text never reaches the shared one (UL-950).
 *
 * For all others (UL-548): the models an admin switched on, in their order,
 * until one answers. {@link AiProvider} makes each single call.
 *
 * - The model's upstream is overloaded, the model is down or the route to it is: the next model,
 *   in the same job. {@link AiModelBreaker} remembers it, so later jobs skip the model for a while.
 * - The provider does not know the model or has nobody to run it: the next one, and this one is out
 *   until the catalog sync has had its turn to switch it off.
 * - The model's moderation refused the text: the next one. The breaker hears nothing, or one person's
 *   text could take the model away from everybody.
 * - An answer that is not the JSON we asked for: one more try, on the next model.
 * - Every model asked is overloaded upstream: the job waits for the first breaker to end, as it
 *   does for our key's limit, but not for ever ({@link AI_CHAIN_MAX_WAIT_MS}). It waits the same
 *   way while another job tries the only model left, or an admin holds it back (UL-951).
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
    private readonly own: AiOwnProviders,
  ) {}

  /**
   * The answer, the model that gave it, and the tokens of every try together.
   *
   * Who answers is decided here for each call, and looked at again as the last thing before each send
   * (`AiOwnProviders.confirm`): when the workspace has saved, switched or removed its provider since,
   * nothing is sent and the call starts again with what is stored now.
   */
  async chat<T>({ workspaceId, countIn, ...request }: AiChainRequest<T>): Promise<AiChatResult<T>> {
    const { signal, deadlineAt } = request;
    const unlessAborted = <R>(work: Promise<R>) => (signal ? untilAborted(signal, work) : work);
    for (let changes = 1; ; changes += 1) {
      const own = await unlessAborted(this.own.find(workspaceId));
      // `confirm` lets nothing leave for any other provider than the one it is counted for here.
      await unlessAborted(countIn(own));
      const beforeSend = async () => {
        await request.beforeSend();
        await unlessAborted(this.own.confirm(workspaceId, own?.version ?? null));
      };
      try {
        if (!own) return await this.askShared({ ...request, beforeSend });
        const leftMs = deadlineAt - performance.now() - AI_CHAIN_RESERVE_MS;
        if (leftMs <= 0) throw new AiUnsentTimeoutError();
        const timeoutMs = Math.min(AI_CHAT_TIMEOUT_MS, leftMs);
        return await own.chat({ ...request, beforeSend, timeoutMs });
      } catch (error) {
        // One that carries tokens is not caught: an earlier model of the chain was paid.
        if (!(error instanceof AiProviderChangedError) || changes === MAX_CHANGES) throw error;
      }
    }
  }

  private async askShared<T>({
    askedAt,
    deadlineAt,
    ...request
  }: Omit<AiChainRequest<T>, 'workspaceId' | 'countIn'>): Promise<AiChatResult<T>> {
    const { provider } = this;
    // Read per call: an admin's switch applies to the next request.
    const list = this.repository.list();
    const models = await (request.signal ? untilAborted(request.signal, list) : list);
    if (models.length === 0) return provider.chat(request);

    const timeLeft = () => deadlineAt - performance.now();
    // The handler's own work took the time: a call cut short at once would be blamed on the model.
    if (timeLeft() <= AI_CHAIN_RESERVE_MS) throw new AiUnsentTimeoutError();
    const spent: AiTokens = { model: null, tokensIn: 0, tokensOut: 0 };
    /** A model answered without `usage`: the tokens of the others do not tell the whole cost. */
    let unmetered = false;
    let tries = 0;
    let answeredBadly = false;
    let throttled = false;
    let failedOtherwise = false;
    let last: unknown;
    /** No second attempt: after a bad answer, for one, it would pay for the same one again. */
    let final = false;
    const held: Candidate[] = [];
    for await (const candidate of this.candidates(models, held)) {
      const attempt = await this.attempt(provider, request, candidate, timeLeft());
      if (attempt.answer) {
        const { answer } = attempt;
        unmetered ||= isUnmetered(answer);
        return {
          ...answer,
          tokensIn: spent.tokensIn + answer.tokensIn,
          tokensOut: spent.tokensOut + answer.tokensOut,
          ...(unmetered && { unmetered }),
        };
      }
      const { error, failure } = attempt;
      const told = throttled || failedOtherwise;
      if (told && error instanceof ProviderGateBusyError && !request.signal?.aborted) {
        // No slot for another model: the failure before it decides. A pause of our key is no such
        // thing: it holds for every model, so the job waits for it. Not after a bad answer: the job
        // would start again at the first model, and pay for the same one again.
        if (answeredBadly || error.reason !== 'cooldown') break;
      }
      const own = spentTokens(error);
      const { model, tokensIn, tokensOut } = own;
      // These say least: they never hide how another model failed, which a retry may cure.
      if (!told || (failure !== 'gone' && failure !== 'moderated')) {
        last = error;
        final = answeredBadly;
      }
      spent.model = model ?? spent.model;
      spent.tokensIn += tokensIn;
      spent.tokensOut += tokensOut;
      unmetered ||= isUnmetered(own);
      tries += 1;
      if (failure === 'upstream_throttled') throttled = true;
      else if (failure !== 'gone') failedOtherwise = true;
      if (answeredBadly || tries === AI_CHAIN_MAX_MODELS || !NEXT_MODEL.has(failure)) break;
      if (timeLeft() < AI_CHAIN_MIN_TIME_MS) break;
      answeredBadly = failure === 'bad_answer';
    }
    const busy = held.find(({ pass }) => pass.state === 'busy');
    // An admin's hold ends by itself, so the job waits for it like for an overloaded model.
    const resting = busy ?? held.find(({ pass }) => pass.state === 'forced');
    if (!failedOtherwise && (throttled || resting)) {
      // The processor wakes an interactive job no later than its queue limit: past it, a wait would
      // be no wait at all.
      const maxWaitMs =
        request.priority === AI_PRIORITY.INTERACTIVE ? AI_QUEUE_MAX_WAIT_MS : AI_CHAIN_MAX_WAIT_MS;
      const leftMs = askedAt.getTime() + maxWaitMs - Date.now();
      const wait = await this.waitForModel(throttled || !busy ? models : null, leftMs);
      // It has waited long enough: the job's second attempt would only ask the same models again.
      if (leftMs <= 0) final = true;
      last = wait ?? last ?? (resting && new AiModelUnavailableError(resting.model.modelId));
    }
    throw withAllTokens(last, spent, { final, unmetered });
  }

  /**
   * What sends the job back to the queue until one of `models` may be free, or for a moment when
   * the only one left is being tried (null). Undefined when it has waited long enough, or when Redis
   * cannot say how long: the failure then counts as any other.
   */
  private async waitForModel(
    models: readonly ChainModel[] | null,
    leftMs: number,
  ): Promise<ProviderGateBusyError | undefined> {
    if (leftMs <= 0) return undefined;
    const freeInMs = models ? await this.breaker.nextFreeIn(models) : PROBE_WAIT_MS;
    if (freeInMs === undefined) return undefined;
    const retryInMs = Math.min(Math.max(freeInMs, MIN_WAIT_MS), leftMs);
    return new ProviderGateBusyError({ reason: 'models', retryInMs }, null);
  }

  /**
   * The models that may be tried now, in order. A breaker is asked only when its model's turn
   * comes, so a probe is never taken for a model that is not called. When every model is held
   * back, the first open one is tried anyway, one that is gone only when all are, and one that
   * another job is trying, or that an admin holds open, never. The models held back are added to
   * `held`.
   */
  private async *candidates(
    models: readonly ChainModel[],
    held: Candidate[],
  ): AsyncGenerator<Candidate> {
    let any = false;
    let redis = true;
    for (const model of models) {
      // Without Redis one failed question is enough for this call.
      const pass: BreakerPass = redis ? await this.breaker.enter(model) : { state: 'unknown' };
      redis = pass.state !== 'unknown';
      if (HELD.has(pass.state)) {
        held.push({ model, pass });
        continue;
      }
      any = true;
      yield { model, pass };
    }
    if (any) return;
    const is = (state: BreakerPass['state']) => held.find(({ pass }) => pass.state === state);
    const first = is('open') ?? ((is('busy') ?? is('forced')) ? undefined : held[0]);
    if (!first) return;
    // Asked again: its time may have ended since, and another job may be trying it by now.
    const pass = await this.breaker.enter(first.model);
    if (pass.state === 'busy' || pass.state === 'forced') held.push({ model: first.model, pass });
    else yield { model: first.model, pass };
  }

  /** One model, its outcome given to its breaker. */
  private async attempt<T>(
    provider: AiProvider,
    request: Omit<AiChainRequest<T>, 'workspaceId' | 'countIn' | 'askedAt' | 'deadlineAt'>,
    { model, pass }: Candidate,
    timeLeftMs: number,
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
      answer = await provider.chat({
        ...request,
        model: model.modelId,
        fallback: true,
        // Our own limit first: the run's would say nothing about the model, and allow no retry.
        timeoutMs: Math.min(AI_CHAT_TIMEOUT_MS, timeLeftMs - AI_CHAIN_RESERVE_MS),
      });
    } catch (error) {
      // A call we stopped ourselves says nothing about the model.
      const failure = request.signal?.aborted ? 'other' : classifyModelFailure(error);
      const cause = rootOf(error);
      let state: BreakerPass['state'] = pass.state;
      if (failure === 'bad_answer' || failure === 'moderated' || failure === 'other') {
        await this.breaker.release(model, pass);
      } else {
        state = await this.breaker.failed(model, pass, {
          upstream: failure === 'upstream_throttled',
          gone: failure === 'gone',
          retryAfterMs: cause instanceof AiModelUnavailableError ? cause.retryAfterMs : undefined,
        });
      }
      log(failure, statusOf(error), state);
      return { answer: null, error, failure };
    }
    log('ok', '200', await this.breaker.succeeded(model, pass));
    return { answer };
  }
}

/** `error`, carrying the tokens of every try and not only its own. */
function withAllTokens(
  error: unknown,
  all: Readonly<AiTokens>,
  { final, unmetered }: { final: boolean; unmetered: boolean },
): unknown {
  const own = spentTokens(error);
  const told = !unmetered || isUnmetered(own);
  if (told && !final && own.tokensIn === all.tokensIn && own.tokensOut === all.tokensOut)
    return error;
  if (error instanceof AiResponseInvalidError && !unmetered) {
    const { problem, model, issues } = error;
    return new AiResponseInvalidError(problem, model, all.tokensIn, all.tokensOut, issues);
  }
  const cause = rootOf(error);
  return new AiTokensSpentError(all.model, all.tokensIn, all.tokensOut, {
    cause,
    final,
    unmetered,
  });
}

function statusOf(error: unknown): string {
  if (error instanceof AiResponseInvalidError) return '200';
  const status = (rootOf(error) as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? String(status) : 'none';
}

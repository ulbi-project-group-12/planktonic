import { Processor } from '@nestjs/bullmq';
import { Inject, type OnApplicationBootstrap } from '@nestjs/common';
import { DelayedError, type Job } from 'bullmq';
import { AI_DELTA_EVENT, type AiRequestErrorCode } from '@app/contracts';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { userRoom } from '../../core/realtime/rooms.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import {
  type ChatGate,
  chatGateOf,
  OWN_SLOT_WAIT_MS,
  type OwnProviderPlace,
  OwnProviderSlots,
} from './ai-chat-gate.js';
import { AiCancelBus } from './ai-cancel.bus.js';
import {
  AiAccessLostError,
  AiOwnSlotBusyError,
  AiRunLostError,
  AiSourceGoneError,
} from './ai-errors.js';
import {
  type AiFailure,
  AiTokensSpentError,
  classifyAiFailure,
  isUnmetered,
  rootOf,
  spentTokens,
} from './ai-failure.js';
import { AI_HANDLERS, type AiHandler } from './ai-handler.js';
import { AiModelRest } from './ai-model-rest.js';
import {
  AI_GENERATION_TIMEOUT_MS,
  AI_PRIORITY,
  AI_QUEUE_MAX_WAIT_MS,
  type AiGateWait,
  type AiGenerateJob,
  type AiPriority,
} from './ai-priority.js';
import { publishAiStatus, queuePlace } from './ai-request-view.js';
import {
  type AiRequestRow,
  AiRequestsRepository,
  type AiTokens,
} from './ai-requests.repository.js';
import { countInDay } from './ai-request-limits.js';
import { AiScopeAccess } from './ai-scope-access.js';
import { AI_MAX_SLEEP_MS, type GateEpoch, sleepAtGate, wakeIfElsewhere } from './gate-sleep.js';
import { storedAnswer } from './ai-stored-answer.js';
import { AiDisabledError, aiSwitchNow, aiSwitchState, AiSwitchUnknownError } from './ai-switch.js';
import { AiTokenBudget, reserveTokensOf } from './ai-token-budget.js';
import {
  AI_CHAT_GATE_KEY,
  AI_EMBED_GATE_KEY,
  ProviderGate,
  ProviderGateBusyError,
  type ProviderGateReason,
} from './provider-gate.js';
import { endedByAbort, untilAborted } from './until-aborted.js';

/** How a job ended; its return value, for logs and tests. */
export type AiGenerateResult = 'DONE' | 'ERROR' | 'CANCELLED' | 'SKIPPED';

/** `ai:delta` pieces are batched: at most one event per this many milliseconds, plus the last. */
export const AI_DELTA_INTERVAL_MS = 150;

/** Spreads the jobs that wake for the same window. */
const DELAY_JITTER_MS = 250;

/** How long a job waits for a worker that cannot tell what the settings say now. */
const SETTINGS_WAIT_MS = 5_000;

/** How many of the 4 jobs of a worker may ask the own providers of workspaces at once. */
const OWN_PROVIDER_JOBS = 2;

/** Never retried: nobody knows when the admin turns the switch on again. */
const SWITCHED_OFF: AiFailure = { code: 'ai.disabled', retryable: false };

/** The epochs of the gates a run may meet, by key. A key that nobody releases is not in it. */
type Epochs = Readonly<Record<string, string | null>>;

/** Why a job sleeps: what the gate said, or null as the key while every model is overloaded. */
interface GateWait {
  key: string | null;
  reason: ProviderGateReason;
  retryInMs: number;
  /** The calls others in the line may still make before the next window. */
  left?: number;
}

const CANCELLED = 'cancelled';
const TIMED_OUT = 'timed_out';

/**
 * Worker side of `ai.generate` (UL-384, architecture §7.4, §10). One job per request, its id the
 * request id. The row decides, not the job:
 *
 * - Only a QUEUED row is claimed (QUEUED → RUNNING in one guarded update), so a repeated job never
 *   starts a second generation.
 * - A RUNNING row at the start of a job means an earlier attempt died mid-generation (a crash, a
 *   lost lock): its outcome is unknown, so the request ends `ai.generation_failed` rather than
 *   billing the model a second time. The earlier run may still be alive (it only lost its lock):
 *   right before the model call it checks that the row is still its own, and sends nothing if not.
 * - Before the claim the author's access to the scope is checked again: the job may have waited
 *   while they left the channel. The handler asks once more right before the model call.
 * - A retryable failure (5xx, timeout of the call, lost connection) puts the row back to QUEUED and
 *   throws, so BullMQ's second attempt claims it again; any other failure, or the last attempt,
 *   stores ERROR with a contract code, never the provider's text.
 * - While the provider gate is closed (UL-539) the request stays QUEUED and the job moves to the
 *   delayed set: waiting spends no attempt. When that move fails, the attempt fails as any other
 *   does, and the last one stores ERROR: a QUEUED row without a job would wait for ever.
 * - Requests that wait for the minute wake by turns (UL-848): each for the window its place in the
 *   line gives it. A new request that meets a line longer than the calls left joins it, once; else it
 *   would take the slot of one that sleeps.
 * - A release of the gate, or a raised limit, ends such a sleep (`AiGateWaiters`).
 * - While the admin's switch `ai.enabled` is off (UL-868) no text leaves the worker: a queued
 *   request ends `ai.disabled`, and a running one does right before its next call, whichever model
 *   that is, without a retry. A call already on its way is not aborted.
 * - A worker whose settings are not read yet, or are older than ADR-0007 allows, does not guess. It
 *   reads them again at the start of a job, where the wait for them harms nothing. Right before a
 *   call it only looks at what it has, as the text is already read: too old, and the request goes
 *   back to QUEUED and its job waits in the delayed set. Neither spends an attempt.
 * - The token budget (UL-386): the reservation made at `POST` is settled once the row has ended, by
 *   whoever ended it from QUEUED, and by the run itself once it has started, also when a cancel or
 *   the sweep ended the row first. Going back to QUEUED keeps it.
 * - A cancel aborts the run through `ai:cancel`; finishing moves only a RUNNING row, so a run
 *   whose cancel message was lost stores nothing but its tokens.
 *
 * - A workspace with an own AI provider (UL-950) waits at the gate of that one and in a line of its
 *   own. A job that slept for another gate than the one its workspace has now asks at once. At most
 *   {@link OWN_PROVIDER_JOBS} such jobs run at a time, one for each workspace; the others wait in turn,
 *   also when the provider was chosen only after the job had started. Waiting spends no attempt.
 *   Each run has the request counted in the day of the provider that answers it.
 * - A run that does not end after its time or a cancel is left behind, and its slot is free again.
 *
 * A provider of `WorkerModule` only (through `AiWorkerModule`).
 */
@Processor(QUEUES.aiGenerate, { concurrency: 4 })
export class AiGenerateProcessor extends QueueProcessor implements OnApplicationBootstrap {
  private readonly running = new Map<string, AbortController>();
  private readonly handlers: ReadonlyMap<string, AiHandler>;
  private readonly ownSlots = new OwnProviderSlots(OWN_PROVIDER_JOBS);

  constructor(
    private readonly repository: AiRequestsRepository,
    private readonly scopeAccess: AiScopeAccess,
    private readonly publisher: RealtimePublisher,
    private readonly cancelBus: AiCancelBus,
    @Inject(AI_HANDLERS) handlers: readonly AiHandler[],
    private readonly gate: ProviderGate,
    private readonly metrics: MetricsService,
    private readonly settings: SettingsService,
    private readonly budget: AiTokenBudget,
    private readonly modelRest: AiModelRest,
  ) {
    super();
    this.handlers = new Map(handlers.map((handler) => [handler.kind, handler]));
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.cancelBus.listen((requestId) => {
      this.running.get(requestId)?.abort(CANCELLED);
    });
  }

  async process(job: Job<AiGenerateJob>, token?: string): Promise<AiGenerateResult> {
    const request = await this.repository.find(job.data.requestId);
    if (request?.status === 'RUNNING') {
      await this.fail(request, 'RUNNING', 'ai.generation_failed');
      return 'SKIPPED';
    }
    if (request?.status !== 'QUEUED') return 'SKIPPED';
    const aiSwitch = await aiSwitchState(this.settings);
    if (aiSwitch === 'off') {
      await this.fail(request, 'QUEUED', 'ai.disabled');
      return 'ERROR';
    }
    // Before the gate is asked: a release after this is then seen once the job sleeps.
    const epochs = await this.readEpochs();
    // A step of a longer wait. The gate is not asked: a wait for overloaded models is not in it, and
    // it would let the job through to spend a slot on them.
    const { notBefore, gate: asleepFor } = job.data;
    const chat = chatGateOf(request.workspaceId, request.workspace?.aiSettings);
    if (
      notBefore !== undefined &&
      notBefore > Date.now() &&
      !isOtherGate(asleepFor, chat) &&
      !this.isReleased(asleepFor, epochs)
    ) {
      const key = asleepFor ? asleepFor.key : AI_CHAT_GATE_KEY;
      return this.sleep(job, token, request, notBefore, asleepFor, askedOf(key, epochs));
    }
    const place = this.ownSlots.placeOf(request.workspaceId);
    if (chat.own && !place.take()) {
      if (isPastQueueLimit(request)) {
        await this.fail(request, 'QUEUED', 'ai.queue_timeout');
        return 'ERROR';
      }
      return this.sleep(job, token, request, Date.now() + ownSlotWaitMs());
    }
    try {
      return await this.start(job, token, request, { chat, aiSwitch, epochs, place });
    } finally {
      place.leave();
    }
  }

  /** Runs a QUEUED request that is not asleep any more, unless something refuses or delays it. */
  private async start(
    job: Job<AiGenerateJob>,
    token: string | undefined,
    request: AiRequestRow,
    {
      chat,
      aiSwitch,
      epochs,
      place,
    }: {
      chat: ChatGate;
      aiSwitch: 'on' | 'unknown';
      epochs: Epochs;
      place: OwnProviderPlace;
    },
  ): Promise<AiGenerateResult> {
    const handler = this.handlers.get(request.kind);
    const refusal = await this.refusal(request, handler);
    if (refusal !== null || !handler) {
      await this.fail(request, 'QUEUED', refusal ?? 'ai.generation_failed');
      return 'ERROR';
    }
    if (aiSwitch === 'unknown') {
      // As for the gate below: a request that has started once may not keep waiting past the limit.
      if (isPastQueueLimit(request)) {
        await this.fail(request, 'QUEUED', 'ai.queue_timeout');
        return 'ERROR';
      }
      return this.sleep(job, token, request, Date.now() + SETTINGS_WAIT_MS);
    }
    // Asked before the claim, so a job that cannot run now never leaves QUEUED.
    let gate;
    try {
      gate = await this.gate.peek(chat.key, request.priority as AiPriority, {
        limits: chat.limits,
      });
    } catch (error) {
      // No Redis: the next attempt may find it. The last one must not leave the row QUEUED.
      if (!isLastAttempt(job)) throw error;
      await this.fail(request, 'QUEUED', 'ai.generation_failed');
      return 'ERROR';
    }
    if (!gate.allowed) {
      // The queue limit for a request that has started once (a retry after a 5xx): it may still
      // run past the limit, but it may not keep waiting for the gate.
      if (isPastQueueLimit(request)) {
        await this.fail(request, 'QUEUED', 'ai.queue_timeout');
        return 'ERROR';
      }
      return this.delay(job, token, request, { ...gate, key: chat.key }, epochs);
    }
    const line = gate.room && (await this.lineBefore(job, request, chat.key, gate.room));
    if (line) return this.delay(job, token, request, line, epochs);
    const claimedAt = new Date();
    if (!(await this.repository.claim(request.id, claimedAt))) return 'SKIPPED';
    publishAiStatus(this.publisher, request.userId, request.id, 'RUNNING');
    return this.generate(job, token, request, handler, claimedAt, epochs, place);
  }

  /**
   * Whether the job sleeps on for a reason that is gone: the gate was released, or its limits are
   * others. One put to sleep by an older worker does not say; it asks once there was any release.
   */
  private isReleased(gate: AiGateWait | undefined, epochs: Epochs): boolean {
    const wasReleased = (epoch: string | null | undefined) =>
      typeof epoch === 'string' && epoch !== '0';
    if (!gate) return Object.values(epochs).some(wasReleased);
    const epoch = gate.key === null ? null : epochs[gate.key];
    if (gate.key === null || typeof epoch !== 'string') return false;
    return gate.mark === undefined
      ? wasReleased(epoch)
      : gate.mark !== this.markOf(gate.key, epoch);
  }

  /** The limits of the embeddings come from the environment: only a restart changes them. */
  private markOf(key: string, epoch: string): string {
    if (key !== AI_CHAT_GATE_KEY) return epoch;
    return `${epoch} ${JSON.stringify(this.settings.get('ai.shared_limits'))}`;
  }

  private async readEpochs(): Promise<Epochs> {
    const [chat, embed] = await Promise.all([
      this.gate.epoch(AI_CHAT_GATE_KEY),
      this.gate.epoch(AI_EMBED_GATE_KEY),
    ]);
    return { [AI_CHAT_GATE_KEY]: chat, [AI_EMBED_GATE_KEY]: embed };
  }

  /**
   * The wait of a new request behind older ones, or null when it may go on. Those sleep until their
   * window, so nobody else would keep the calls left for them. Only at its first start: what is ahead
   * may wait for something else for hours, and must not hold anybody back twice.
   */
  private async lineBefore(
    job: Job<AiGenerateJob>,
    request: AiRequestRow,
    key: string,
    { left, nextWindowInMs }: { left: number; nextWindowInMs: number },
  ): Promise<GateWait | null> {
    if (job.attemptsStarted !== 1) return null;
    // Its place only makes the order fair: without it the request just runs.
    const position = await this.repository.queuePosition(request).catch(() => null);
    if (position === null || position <= left) return null;
    return { key, reason: 'minute', retryInMs: nextWindowInMs, left };
  }

  /**
   * Puts the job of a QUEUED request back to sleep until the gate may open, without spending an
   * attempt, and tells the author where it stands. Throws BullMQ's `DelayedError` once the job
   * sleeps.
   */
  private async delay(
    job: Job<AiGenerateJob>,
    token: string | undefined,
    request: AiRequestRow,
    { key, reason, retryInMs, left = 0 }: GateWait,
    epochs: Epochs,
  ): Promise<AiGenerateResult> {
    // A point in time, not a duration: the queries below take their own time.
    const opensAt = Date.now() + retryInMs;
    const position = await this.tellPlace(request, key === null ? retryInMs : 0);
    let wakeAt =
      reason === 'minute' && key === AI_CHAT_GATE_KEY
        ? opensAt + this.gate.turnMs(request.priority as AiPriority, (position ?? 1) - left)
        : opensAt + Math.floor(Math.random() * DELAY_JITTER_MS);
    // An interactive request wakes no later than its queue limit, to end `ai.queue_timeout` then
    // and not at the next day's reset.
    if (request.priority === AI_PRIORITY.INTERACTIVE) {
      wakeAt = Math.min(wakeAt, request.createdAt.getTime() + AI_QUEUE_MAX_WAIT_MS + 1);
    }
    const asked = askedOf(key, epochs);
    const gate: AiGateWait = key === null ? { key, until: wakeAt } : { key };
    if (asked?.epoch) gate.mark = this.markOf(asked.key, asked.epoch);
    return this.sleep(job, token, request, wakeAt, gate, asked, () => {
      this.metrics.aiGateDelayed.inc({ key: gateLabel(key), reason });
    });
  }

  /**
   * Tells the author where a request that goes back to sleep stands, and returns it; null when it is
   * not known. Called while its job still holds the lock: once it is delayed, another slot may run it,
   * and its RUNNING must not be followed by this QUEUED. `sleepsMs`: its own wait for models.
   */
  private async tellPlace(request: AiRequestRow, sleepsMs = 0): Promise<number | null> {
    try {
      const place = await queuePlace(this.repository, this.gate, request, async () =>
        Math.max(sleepsMs, await this.modelRest.leftMs()),
      );
      // Null: cancelled meanwhile, and the author has heard it.
      if (!place) return null;
      publishAiStatus(this.publisher, request.userId, request.id, 'QUEUED', null, place);
      return place.position;
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.logger.warn(`AI request ${request.id}: its queue place was not sent (${why})`);
      return null;
    }
  }

  /**
   * Moves the job of a QUEUED request to the delayed set until `until`, at most
   * {@link AI_MAX_SLEEP_MS} at once, and throws BullMQ's `DelayedError`. When the move of the last
   * attempt fails, the request ends instead. `gate` and `asked` are of a wait for a gate.
   */
  private async sleep(
    job: Job<AiGenerateJob>,
    token: string | undefined,
    request: AiRequestRow,
    until: number,
    gate?: AiGateWait,
    asked: GateEpoch | null = null,
    onDelayed?: () => void,
  ): Promise<AiGenerateResult> {
    try {
      // A wait for the settings leaves `gate` as it was: waking early does it no harm.
      const before = job.data;
      const now = gate ?? before.gate;
      const notBefore = until - Date.now() > AI_MAX_SLEEP_MS ? until : undefined;
      if (
        notBefore !== before.notBefore ||
        now?.key !== before.gate?.key ||
        now?.mark !== before.gate?.mark ||
        now?.until !== before.gate?.until
      ) {
        await job.updateData({
          requestId: before.requestId,
          ...(notBefore === undefined ? {} : { notBefore }),
          ...(now && { gate: now }),
        });
      }
      // Counted after the write above, so that a slow one does not move the end of the wait.
      await sleepAtGate(job, token, until - Date.now(), this.gate, asked);
    } catch (error) {
      // BullMQ retries the job, except after the last attempt. If the move did happen and only its
      // answer was lost, the job wakes to a finished row and is skipped.
      if (!isLastAttempt(job)) throw error;
      const why = error instanceof Error ? error.message : String(error);
      this.logger.warn(`AI request ${request.id}: its job could not be delayed (${why})`);
      await this.fail(request, 'QUEUED', 'ai.generation_failed');
      return 'ERROR';
    }
    onDelayed?.();
    if (gate) {
      const { workspaceId } = request;
      await wakeIfElsewhere(job, async () => {
        const stored = await this.repository.findOwnProvider(workspaceId);
        return isOtherGate(gate, chatGateOf(workspaceId, stored));
      });
    }
    throw new DelayedError();
  }

  /** Why a QUEUED request must not run, or null. */
  private async refusal(
    request: AiRequestRow,
    handler: AiHandler | undefined,
  ): Promise<AiRequestErrorCode | null> {
    // The queue limit counts the wait before the first start only: a retry after a failed run has
    // already waited its turn, and its generation time is not queue time.
    const firstStart = request.startedAt === null;
    if (firstStart && isPastQueueLimit(request)) {
      return 'ai.queue_timeout';
    }
    if (!handler) {
      this.logger.warn(`AI request ${request.id}: no handler for kind ${request.kind}`);
      return 'ai.generation_failed';
    }
    const scope = await this.scopeAccess.stateOf(request.userId, request);
    if (scope === 'gone') {
      this.logger.warn(`AI request ${request.id}: the source of its scope was deleted`);
      return 'ai.source_gone';
    }
    if (scope === 'denied') {
      this.logger.warn(`AI request ${request.id}: the author can no longer read its scope`);
      return 'ai.generation_failed';
    }
    return null;
  }

  private async generate(
    job: Job<AiGenerateJob>,
    token: string | undefined,
    request: AiRequestRow,
    handler: AiHandler,
    claimedAt: Date,
    epochs: Epochs,
    place: OwnProviderPlace,
  ): Promise<AiGenerateResult> {
    // Observed once: a run the gate refuses has not started, and comes back here.
    const waitedMs = request.startedAt === null ? Date.now() - request.createdAt.getTime() : null;
    let refused = false;
    // Remembered here: the model chain may wrap the error, which then says nothing by its class.
    let stopped = null as 'off' | 'unknown' | null;
    // An answer that is paid for and not stored yet: storing it may fail as well.
    let unsaved: AiTokens | null = null;
    const controller = new AbortController();
    this.running.set(request.id, controller);
    const timer = setTimeout(() => {
      controller.abort(TIMED_OUT);
    }, AI_GENERATION_TIMEOUT_MS);
    const deadlineAt = performance.now() + AI_GENERATION_TIMEOUT_MS;
    const deltas = new DeltaBatcher((index, text) => {
      this.publisher.publish(userRoom(request.userId), AI_DELTA_EVENT, {
        requestId: request.id,
        index,
        text,
      });
    });
    try {
      const run = handler.run({
        request,
        signal: controller.signal,
        deadlineAt,
        confirmAccess: async () => {
          const scope = await this.scopeAccess.stateOf(request.userId, request);
          if (scope === 'gone') throw new AiSourceGoneError();
          if (scope === 'denied') throw new AiAccessLostError();
          // The last query, so that as little time as possible passes between it and the call.
          if (!(await this.repository.isRunning(request.id, claimedAt))) {
            throw new AiRunLostError();
          }
          // After the queries, as the switch may have gone off during them, and from memory only: the
          // handler has read the text, which must not wait here for the settings.
          const now = aiSwitchNow(this.settings);
          if (now === 'on') return;
          stopped = now;
          throw now === 'off' ? new AiDisabledError() : new AiSwitchUnknownError();
        },
        countIn: async (own) => {
          // The workspace may have got its provider after this job was let in for the shared one.
          if (own) place.require();
          await countInDay(
            this.budget,
            this.settings,
            request,
            own,
            request.tokensIn + request.tokensOut,
            () => untilAborted(controller.signal, this.repository.isRunning(request.id, claimedAt)),
          );
        },
        emitDelta: (text) => {
          if (!controller.signal.aborted) deltas.push(text);
        },
      });
      const output = await endedByAbort(controller.signal, run);
      const tokens = await this.charged(request, output);
      unsaved = tokens;
      // The answer came after the deadline or a cancel: it is never stored as DONE.
      if (controller.signal.aborted) {
        return await this.failed(job, request, controller.signal, classifyAiFailure(null), tokens);
      }
      deltas.flush();
      const finished = this.repository.finish(request.id, storedAnswer(output), tokens);
      if (!(await this.moved(request, tokens, finished))) return 'CANCELLED';
      publishAiStatus(this.publisher, request.userId, request.id, 'DONE');
      await this.settle(request);
      return 'DONE';
    } catch (error) {
      const cause = rootOf(error);
      const tokens = unsaved ?? (await this.charged(request, spentTokens(error)));
      // Another job took the last slot, or the provider said 429.
      if (cause instanceof ProviderGateBusyError && !controller.signal.aborted) {
        refused = true;
        const back = this.repository.putBack(request.id, request.startedAt, tokens);
        if (!(await this.moved(request, tokens, back))) return 'CANCELLED';
        return await this.delay(job, token, request, cause, epochs);
      }
      if (cause instanceof AiRunLostError) {
        // An earlier model of the chain may have answered before the row was lost.
        await this.moved(request, tokens, Promise.resolve(false));
        this.logger.warn(`AI request ${request.id}: it ended during its run, no more was sent`);
        return 'SKIPPED';
      }
      const paid = error instanceof AiTokensSpentError;
      if (cause instanceof AiSwitchUnknownError) stopped = 'unknown';
      const waitMs =
        cause instanceof AiOwnSlotBusyError
          ? ownSlotWaitMs()
          : stopped === 'unknown'
            ? SETTINGS_WAIT_MS
            : null;
      if (waitMs !== null && !paid && !controller.signal.aborted) {
        refused = true;
        const back = this.repository.putBack(request.id, request.startedAt, tokens);
        if (!(await this.moved(request, tokens, back))) return 'CANCELLED';
        await this.tellPlace(request);
        return await this.sleep(job, token, request, Date.now() + waitMs);
      }
      // The last look of the model chain may find it too.
      if (cause instanceof AiDisabledError) stopped = 'off';
      let failure = classifyAiFailure(error);
      if (stopped === 'off') failure = SWITCHED_OFF;
      // Something was paid for in this run: going back for free could pay for it without end. The
      // attempt is spent, and a bad answer is not bought twice, as after any other failure.
      else if (stopped === 'unknown') failure = { ...failure, retryable: paid && !error.final };
      return await this.failed(job, request, controller.signal, failure, tokens);
    } finally {
      clearTimeout(timer);
      // Another slot may already run this job again, with a controller of its own.
      if (this.running.get(request.id) === controller) this.running.delete(request.id);
      if (!refused && waitedMs !== null) {
        const { key } = chatGateOf(request.workspaceId, request.workspace?.aiSettings);
        this.metrics.aiQueueWait.observe({ key: gateLabel(key) }, waitedMs / 1000);
      }
    }
  }

  private async failed(
    job: Job<AiGenerateJob>,
    request: AiRequestRow,
    signal: AbortSignal,
    cause: AiFailure,
    tokens: AiTokens,
  ): Promise<AiGenerateResult> {
    if (signal.reason === CANCELLED) {
      await this.moved(request, tokens, Promise.resolve(false));
      return 'CANCELLED';
    }
    const failure: AiFailure =
      signal.reason === TIMED_OUT ? { code: 'ai.provider_timeout', retryable: false } : cause;
    if (failure.retryable && !isLastAttempt(job)) {
      const back = this.repository.requeue(request.id, tokens);
      if (!(await this.moved(request, tokens, back))) return 'CANCELLED';
      publishAiStatus(this.publisher, request.userId, request.id, 'QUEUED');
      // A fresh error: the provider's message may echo the prompt, and BullMQ stores the reason.
      throw new Error(`AI request ${request.id} failed (${failure.code}), retrying`);
    }
    this.logger.warn(`AI request ${request.id} failed: ${failure.code}`);
    const ended = this.fail(request, 'RUNNING', failure.code, tokens);
    if (await this.moved(request, tokens, ended)) await this.settle(request);
    return 'ERROR';
  }

  /**
   * How `move`, which stores the run's tokens with the new status, went. When a cancel or the sweep
   * ended the row first, they are added to the ended row, and the run settles its budget: every way
   * out of a run comes through here.
   */
  private async moved(
    request: AiRequestRow,
    tokens: AiTokens,
    move: Promise<boolean>,
  ): Promise<boolean> {
    if (await move) return true;
    if (tokens.tokensIn + tokens.tokensOut > 0) {
      await this.repository.recordLateTokens(request.id, tokens);
    }
    await this.settle(request);
    return false;
  }

  /**
   * What the row is to say a run spent. When that is not known, the reservation is kept, before the
   * row moves: a cancel of a request that waits for its second attempt settles it. Should Redis not
   * confirm that, the row itself counts a whole reservation as spent, so no later settle gives it
   * back, whoever makes it.
   */
  private async charged({ id, kind }: AiRequestRow, spent: AiTokens): Promise<AiTokens> {
    const { model, tokensIn, tokensOut } = spent;
    const lost = isUnmetered(spent) && !(await this.budget.keep(id));
    return { model, tokensIn: tokensIn + (lost ? reserveTokensOf(kind) : 0), tokensOut };
  }

  private settle({ id }: AiRequestRow): Promise<void> {
    return this.budget.settleRequest(this.repository, id);
  }

  private async fail(
    request: AiRequestRow,
    from: 'QUEUED' | 'RUNNING',
    code: AiRequestErrorCode,
    tokens?: AiTokens,
  ): Promise<boolean> {
    const moved = await this.repository.fail(request.id, from, code, tokens);
    if (moved) publishAiStatus(this.publisher, request.userId, request.id, 'ERROR', code);
    // A RUNNING one is settled by its run, which may still be alive when another job ends the row.
    if (moved && from === 'QUEUED') await this.settle(request);
    return moved;
  }
}

function ownSlotWaitMs(): number {
  return OWN_SLOT_WAIT_MS + Math.floor(Math.random() * DELAY_JITTER_MS);
}

function isPastQueueLimit({ priority, createdAt }: AiRequestRow): boolean {
  return (
    priority === AI_PRIORITY.INTERACTIVE && Date.now() - createdAt.getTime() > AI_QUEUE_MAX_WAIT_MS
  );
}

/**
 * Whether the job sleeps for a chat gate its workspace does not use any more; overloaded models are the
 * shared provider's. A job of an older worker does not say, and then it slept for the shared one.
 */
function isOtherGate(asleepFor: AiGateWait | undefined, chat: ChatGate): boolean {
  if (asleepFor?.key === AI_EMBED_GATE_KEY) return false;
  return (asleepFor?.key ?? AI_CHAT_GATE_KEY) !== chat.key;
}

/** What to compare once the job sleeps; null when no release can end its wait. */
function askedOf(key: string | null, epochs: Epochs): GateEpoch | null {
  return key === null ? null : { key, epoch: epochs[key] ?? null };
}

/** The metric's label. A workspace's own key never becomes one: there would be a series for each. */
function gateLabel(key: string | null): string {
  if (key === null || key === AI_CHAT_GATE_KEY) return AI_CHAT_GATE_KEY;
  return key === AI_EMBED_GATE_KEY ? key : 'chat:own';
}

function isLastAttempt(job: Job): boolean {
  return job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
}

/** Joins answer pieces into at most one `ai:delta` per AI_DELTA_INTERVAL_MS. */
class DeltaBatcher {
  private pending = '';
  private index = 0;
  private lastSentAt = 0;

  constructor(private readonly send: (index: number, text: string) => void) {}

  push(text: string): void {
    this.pending += text;
    if (Date.now() - this.lastSentAt >= AI_DELTA_INTERVAL_MS) this.flush();
  }

  flush(): void {
    if (this.pending === '') return;
    this.send(this.index, this.pending);
    this.index += 1;
    this.pending = '';
    this.lastSentAt = Date.now();
  }
}

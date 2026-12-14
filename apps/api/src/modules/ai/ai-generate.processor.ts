import { Processor } from '@nestjs/bullmq';
import { Inject, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'bullmq';
import { AI_DELTA_EVENT, type AiRequestErrorCode } from '@app/contracts';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { userRoom } from '../../core/realtime/rooms.js';
import { AiCancelBus } from './ai-cancel.bus.js';
import { type AiFailure, classifyAiFailure, spentTokens } from './ai-failure.js';
import { AI_HANDLERS, type AiHandler } from './ai-handler.js';
import {
  AI_GENERATION_TIMEOUT_MS,
  AI_PRIORITY,
  AI_QUEUE_MAX_WAIT_MS,
  type AiGenerateJob,
} from './ai-priority.js';
import { publishAiStatus } from './ai-request-view.js';
import {
  type AiRequestRow,
  AiRequestsRepository,
  type AiTokens,
} from './ai-requests.repository.js';
import { AiScopeAccess } from './ai-scope-access.js';

/** How a job ended; its return value, for logs and tests. */
export type AiGenerateResult = 'DONE' | 'ERROR' | 'CANCELLED' | 'SKIPPED';

/** `ai:delta` pieces are batched: at most one event per this many milliseconds, plus the last. */
export const AI_DELTA_INTERVAL_MS = 150;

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
 *   billing the model a second time.
 * - Before the claim the author's access to the scope is checked again: the job may have waited
 *   while they left the channel.
 * - A retryable failure (5xx, timeout of the call, lost connection) puts the row back to QUEUED and
 *   throws, so BullMQ's second attempt claims it again; any other failure, or the last attempt,
 *   stores ERROR with a contract code, never the provider's text.
 * - A cancel aborts the run through `ai:cancel`; finishing moves only a RUNNING row, so a run
 *   whose cancel message was lost stores nothing but its tokens.
 *
 * A provider of `WorkerModule` only (through `AiWorkerModule`).
 */
@Processor(QUEUES.aiGenerate, { concurrency: 4 })
export class AiGenerateProcessor extends QueueProcessor implements OnApplicationBootstrap {
  private readonly running = new Map<string, AbortController>();
  private readonly handlers: ReadonlyMap<string, AiHandler>;

  constructor(
    private readonly repository: AiRequestsRepository,
    private readonly scopeAccess: AiScopeAccess,
    private readonly publisher: RealtimePublisher,
    private readonly cancelBus: AiCancelBus,
    @Inject(AI_HANDLERS) handlers: readonly AiHandler[],
  ) {
    super();
    this.handlers = new Map(handlers.map((handler) => [handler.kind, handler]));
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.cancelBus.listen((requestId) => {
      this.running.get(requestId)?.abort(CANCELLED);
    });
  }

  async process(job: Job<AiGenerateJob>): Promise<AiGenerateResult> {
    const request = await this.repository.find(job.data.requestId);
    if (request?.status === 'RUNNING') {
      await this.fail(request, 'RUNNING', 'ai.generation_failed');
      return 'SKIPPED';
    }
    if (request?.status !== 'QUEUED') return 'SKIPPED';

    const handler = this.handlers.get(request.kind);
    const refusal = await this.refusal(request, handler);
    if (refusal !== null || !handler) {
      await this.fail(request, 'QUEUED', refusal ?? 'ai.generation_failed');
      return 'ERROR';
    }
    if (!(await this.repository.claim(request.id))) return 'SKIPPED';
    publishAiStatus(this.publisher, request.userId, request.id, 'RUNNING');
    return this.generate(job, request, handler);
  }

  /** Why a QUEUED request must not run, or null. */
  private async refusal(
    request: AiRequestRow,
    handler: AiHandler | undefined,
  ): Promise<AiRequestErrorCode | null> {
    // The queue limit counts the wait before the first start only: a retry after a failed run has
    // already waited its turn, and its generation time is not queue time.
    const waitedMs = Date.now() - request.createdAt.getTime();
    const firstStart = request.startedAt === null;
    if (
      firstStart &&
      request.priority === AI_PRIORITY.INTERACTIVE &&
      waitedMs > AI_QUEUE_MAX_WAIT_MS
    ) {
      return 'ai.queue_timeout';
    }
    if (!handler) {
      this.logger.warn(`AI request ${request.id}: no handler for kind ${request.kind}`);
      return 'ai.generation_failed';
    }
    if (!(await this.scopeAccess.canStillRead(request.userId, request))) {
      this.logger.warn(`AI request ${request.id}: the author can no longer read its scope`);
      return 'ai.generation_failed';
    }
    return null;
  }

  private async generate(
    job: Job<AiGenerateJob>,
    request: AiRequestRow,
    handler: AiHandler,
  ): Promise<AiGenerateResult> {
    const controller = new AbortController();
    this.running.set(request.id, controller);
    const timer = setTimeout(() => {
      controller.abort(TIMED_OUT);
    }, AI_GENERATION_TIMEOUT_MS);
    const deltas = new DeltaBatcher((index, text) => {
      this.publisher.publish(userRoom(request.userId), AI_DELTA_EVENT, {
        requestId: request.id,
        index,
        text,
      });
    });
    try {
      const output = await handler.run({
        request,
        signal: controller.signal,
        emitDelta: (text) => {
          deltas.push(text);
        },
      });
      deltas.flush();
      const tokens = {
        model: output.model,
        tokensIn: output.tokensIn,
        tokensOut: output.tokensOut,
      };
      if (await this.repository.finish(request.id, output.result, tokens)) {
        publishAiStatus(this.publisher, request.userId, request.id, 'DONE');
        return 'DONE';
      }
      await this.repository.recordCancelledTokens(request.id, tokens);
      return 'CANCELLED';
    } catch (error) {
      return await this.failed(job, request, controller.signal, error);
    } finally {
      clearTimeout(timer);
      this.running.delete(request.id);
    }
  }

  private async failed(
    job: Job<AiGenerateJob>,
    request: AiRequestRow,
    signal: AbortSignal,
    error: unknown,
  ): Promise<AiGenerateResult> {
    const tokens = spentTokens(error);
    if (signal.reason === CANCELLED) {
      await this.repository.recordCancelledTokens(request.id, tokens);
      return 'CANCELLED';
    }
    const failure: AiFailure =
      signal.reason === TIMED_OUT
        ? { code: 'ai.provider_timeout', retryable: false }
        : classifyAiFailure(error);
    const lastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    if (failure.retryable && !lastAttempt) {
      if (!(await this.repository.requeue(request.id, tokens))) return 'CANCELLED';
      publishAiStatus(this.publisher, request.userId, request.id, 'QUEUED');
      // A fresh error: the provider's message may echo the prompt, and BullMQ stores the reason.
      throw new Error(`AI request ${request.id} failed (${failure.code}), retrying`);
    }
    this.logger.warn(`AI request ${request.id} failed: ${failure.code}`);
    if (!(await this.fail(request, 'RUNNING', failure.code, tokens))) {
      await this.repository.recordCancelledTokens(request.id, tokens);
    }
    return 'ERROR';
  }

  private async fail(
    request: AiRequestRow,
    from: 'QUEUED' | 'RUNNING',
    code: AiRequestErrorCode,
    tokens?: AiTokens,
  ): Promise<boolean> {
    const moved = await this.repository.fail(request.id, from, code, tokens);
    if (moved) publishAiStatus(this.publisher, request.userId, request.id, 'ERROR', code);
    return moved;
  }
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

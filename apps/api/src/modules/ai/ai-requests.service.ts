import { InjectQueue } from '@nestjs/bullmq';
import { BadRequestException, HttpException, Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  AI_QUOTA_EXHAUSTED_CODE,
  type AiQuotaExhaustedResponse,
  type AiRequest,
  type CreateAiRequest,
  errorMessage,
  fieldConflictIssue,
  type ValidationErrorResponse,
} from '@app/contracts';
import { apiError, statusText } from '../../core/errors/api-error.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { RateLimiter } from '../../core/rate-limit/rate-limiter.js';
import { rateLimitedException } from '../../core/rate-limit/user-rate-limits.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import { AiCancelBus } from './ai-cancel.bus.js';
import { AiCitationAccess } from './ai-citation-access.js';
import {
  AI_GENERATE_JOB,
  AI_KIND_PRIORITY,
  AI_PRIORITY,
  AI_QUEUE_MAX_WAIT_MS,
  type AiGenerateJob,
  aiGenerateJobOptions,
  type AiPriority,
} from './ai-priority.js';
import { publishAiStatus, queuePlace, toAiRequest } from './ai-request-view.js';
import { type AiRequestRow, AiRequestsRepository } from './ai-requests.repository.js';
import { AiScopeAccess, type ResolvedAiScope } from './ai-scope-access.js';
import { readStoredAnswer } from './ai-stored-answer.js';
import { AI_CHAT_GATE_KEY, ProviderGate } from './provider-gate.js';

/**
 * The api side of the AI pipeline (UL-384): check the scope, store the request QUEUED, enqueue
 * `ai.generate`. Only the worker calls the model. A request belongs to its author alone.
 */
@Injectable()
export class AiRequestsService {
  private readonly logger = new Logger(AiRequestsService.name);

  constructor(
    private readonly repository: AiRequestsRepository,
    private readonly scopeAccess: AiScopeAccess,
    private readonly publisher: RealtimePublisher,
    private readonly cancelBus: AiCancelBus,
    private readonly limiter: RateLimiter,
    private readonly settings: SettingsService,
    @InjectQueue(QUEUES.aiGenerate) private readonly queue: Queue<AiGenerateJob>,
    private readonly gate: ProviderGate,
    private readonly citations: AiCitationAccess,
  ) {}

  async createRequest(body: CreateAiRequest, userId: string): Promise<AiRequest> {
    const scope = await this.scopeAccess.resolve(userId, body.scope);
    // A retry of a stored request is answered before both limits: it asks nothing new, so a lost
    // response stays recoverable on a spent day and however many requests the user has made since.
    let earlier = await this.repository.findByClientRequestId(userId, body.clientRequestId);
    const priority = AI_KIND_PRIORITY[body.kind];
    if (!earlier) {
      // Before both limits: a refused request spends neither. This process may know the switch late
      // or not at all yet; the worker asks again before every call (AiGenerateProcessor).
      if (!this.settings.get('ai.enabled')) throw apiError(503, 'ai.disabled');
      assertKindAcceptsScope(body.kind, scope);
      // The spent day first: a request it refuses must not count against the user's own limit.
      const refusal = await this.spentDayRefusal(priority);
      if (refusal) {
        // The same request sent twice at once: the other one may have been stored meanwhile.
        earlier = await this.repository.findByClientRequestId(userId, body.clientRequestId);
        if (!earlier) throw refusal;
      } else {
        await this.enforceRequestLimit(userId);
      }
    }
    const { row, created } = earlier
      ? { row: earlier, created: false }
      : await this.repository.insertOrFind({
          userId,
          ...scope,
          kind: body.kind,
          scope: body.scope,
          question: body.question ?? null,
          clientRequestId: body.clientRequestId,
          priority,
        });
    // A new row, or a retry of one whose job may never have reached Redis or failed before it
    // touched the row: adding it again under the same job id is a no-op while a live job exists,
    // and the repair otherwise. The stored priority wins over this retry's kind.
    if (row.status === 'QUEUED') {
      if (!created) await this.removeFailedJob(row.id);
      await this.enqueue(row.id, row.priority as AiPriority);
    }
    return this.view(row);
  }

  async getRequest(requestId: string, userId: string): Promise<AiRequest> {
    const row = await this.repository.findOwn(requestId, userId);
    if (!row) throw apiError(404, 'ai.request_not_found');
    if (row.status !== 'QUEUED') return this.view(row);
    return toAiRequest(row, await queuePlace(this.repository, this.gate, row));
  }

  async cancelRequest(requestId: string, userId: string): Promise<AiRequest> {
    const cancelledFrom = await this.repository.cancel(requestId, userId);
    const row = await this.repository.findOwn(requestId, userId);
    if (!row) throw apiError(404, 'ai.request_not_found');
    if (cancelledFrom === null) throw apiError(409, 'ai.request_already_finished');

    if (cancelledFrom === 'QUEUED') {
      // The worker would skip it anyway (it claims QUEUED rows only); this frees the slot.
      await this.queue.remove(requestId).catch((error: unknown) => {
        this.logger.warn(`AI job ${requestId} was not removed: ${String(error)}`);
      });
    } else {
      await this.cancelBus.publish(requestId);
    }
    publishAiStatus(this.publisher, userId, requestId, 'CANCELLED');
    return toAiRequest(row);
  }

  /**
   * The request as its author may read it now. The answer is a copy of what its scope and its
   * sources say, so it goes with the right to read the scope (lead's decision 2026-12-22) and every
   * source of its prompt, cited or not: without it the request stays `DONE` with no `result`. Nothing is erased, so regained access shows it again.
   */
  private async view(row: AiRequestRow): Promise<AiRequest> {
    const request = toAiRequest(row);
    if (request.result === null) return request;
    if (
      !(await this.scopeAccess.canStillRead(row.userId, row)) ||
      !(await this.canReadSources(row))
    ) {
      return { ...request, result: null };
    }
    const citations = await this.citations.forReader(row.userId, request.result.citations);
    return { ...request, result: { ...request.result, citations } };
  }

  private async canReadSources(row: AiRequestRow): Promise<boolean> {
    const readScope = readStoredAnswer(row.result)?.readScope ?? null;
    // It does not say what it was written from: only a scope of one channel answers for it.
    if (readScope === null) return row.channelId !== null;
    return this.scopeAccess.canReadSources(row.userId, row.workspaceId, readScope);
  }

  /**
   * `429 ai.quota_exhausted` for a new interactive request once the shared daily quota is spent, or
   * the provider asked for a pause longer than such a request may wait (one that crosses midnight
   * UTC outlasts the day's mark): nobody waits that long for an answer on screen. Other priorities
   * are stored and wait. Fails open without Redis (unlike the per-user limit): the worker's gate
   * still protects the provider.
   */
  private async spentDayRefusal(priority: AiPriority): Promise<HttpException | null> {
    if (priority !== AI_PRIORITY.INTERACTIVE) return null;
    const gate = await this.gate.peek(AI_CHAT_GATE_KEY, priority).catch(() => null);
    if (gate === null || gate.allowed) return null;
    const longPause = gate.reason === 'cooldown' && gate.retryInMs > AI_QUEUE_MAX_WAIT_MS;
    if (gate.reason !== 'day' && !longPause) return null;
    const body: AiQuotaExhaustedResponse = {
      statusCode: 429,
      code: AI_QUOTA_EXHAUSTED_CODE,
      message: errorMessage(AI_QUOTA_EXHAUSTED_CODE),
      error: statusText(429),
      retryAfterMs: Math.ceil(gate.retryInMs),
      resetAt: new Date(gate.resetAt ?? Date.now() + gate.retryInMs).toISOString(),
    };
    return new HttpException(body, 429);
  }

  /**
   * The per-user limit (UL-385), counted in Redis for all replicas: over it, 429 with
   * retryAfterMs at once; nothing is stored or queued.
   */
  private async enforceRequestLimit(userId: string): Promise<void> {
    const decision = await this.limiter.consume(
      this.settings.get('rate_limits.ai_request').map(({ limit, windowMs }) => ({
        scope: `ai:request:${String(windowMs)}`,
        subject: userId,
        limit,
        windowMs,
      })),
    );
    if (!decision.allowed) throw rateLimitedException(decision.retryAfterMs);
  }

  /** A job that failed keeps its id in Redis for 14 days and would block the repair. */
  private async removeFailedJob(requestId: string): Promise<void> {
    try {
      const job = await this.queue.getJob(requestId);
      if (job && (await job.isFailed())) await job.remove();
    } catch (error) {
      this.logger.warn(`AI job ${requestId} was not checked: ${String(error)}`);
    }
  }

  private async enqueue(requestId: string, priority: AiPriority): Promise<void> {
    try {
      await this.queue.add(
        AI_GENERATE_JOB,
        { requestId },
        aiGenerateJobOptions(requestId, priority),
      );
    } catch (error) {
      // The row stays QUEUED: a retry with the same clientRequestId enqueues it again.
      this.logger.error(
        `AI request ${requestId} was stored but not queued: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw apiError(503, 'service.unavailable', { message: 'AI queue is unavailable' });
    }
  }
}

/**
 * Which scope a kind takes. Task drafts read one thread, and only of a project's channel: a direct
 * message has no project whose members could take the tasks.
 */
function assertKindAcceptsScope(kind: CreateAiRequest['kind'], scope: ResolvedAiScope): void {
  if (kind !== 'TASKS' || (scope.rootMessageId !== null && scope.projectId !== null)) return;
  const response: ValidationErrorResponse = {
    statusCode: 400,
    code: 'validation.failed',
    message: errorMessage('validation.failed'),
    issues: [fieldConflictIssue('scope', 'validation.invalid_value')],
  };
  throw new BadRequestException(response);
}

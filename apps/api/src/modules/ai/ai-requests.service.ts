import { randomUUIDv7 } from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { BadRequestException, HttpException, Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  AI_DAILY_REQUESTS_EXHAUSTED_CODE,
  AI_QUOTA_EXHAUSTED_CODE,
  AI_TOKEN_BUDGET_EXHAUSTED_CODE,
  AI_WORKSPACE_DAILY_REQUESTS_EXHAUSTED_CODE,
  AI_WORKSPACE_TOKEN_BUDGET_EXHAUSTED_CODE,
  type AiDailyRequestsExhaustedResponse,
  type AiQuotaExhaustedResponse,
  type AiRequest,
  type AiTokenBudgetExhaustedResponse,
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
import { catchupParams } from './ai-request-params.js';
import { publishAiStatus, queuePlace, toAiRequest } from './ai-request-view.js';
import {
  type AiRequestRow,
  AiRequestsRepository,
  type NewAiRequest,
} from './ai-requests.repository.js';
import { AiScopeAccess, type AskedAiScope, canReadSources } from './ai-scope-access.js';
import { readStoredAnswer } from './ai-stored-answer.js';
import { type AiBudgetDecision, AiTokenBudget, reserveTokensOf } from './ai-token-budget.js';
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
    private readonly budget: AiTokenBudget,
  ) {}

  async createRequest(body: CreateAiRequest, userId: string): Promise<AiRequest> {
    const scope = await this.scopeAccess.resolve(userId, body.scope);
    // A retry of a stored request is answered before every limit: it asks nothing new, so a lost
    // response stays recoverable on a spent day and however many requests the user has made since.
    let earlier = await this.repository.findByClientRequestId(userId, body.clientRequestId);
    const priority = AI_KIND_PRIORITY[body.kind];
    const input: NewAiRequest & { id: string } = {
      // Here and not in the database: the budget is reserved under it before the row exists.
      id: randomUUIDv7(),
      userId,
      // By name: the type of the channel has no column.
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      channelId: scope.channelId,
      rootMessageId: scope.rootMessageId,
      kind: body.kind,
      scope: body.scope,
      question: body.question ?? null,
      clientRequestId: body.clientRequestId,
      priority,
    };
    if (!earlier) {
      // Before the limits: a refused request spends none. This process may know the switch late
      // or not at all yet; the worker asks again before every call (AiGenerateProcessor).
      if (!this.settings.get('ai.enabled')) throw apiError(503, 'ai.disabled');
      assertKindAcceptsScope(body.kind, scope);
      // Before the budget is reserved: a read that fails after it would leave the reservation behind.
      if (body.kind === 'CATCHUP' && scope.channelId !== null) {
        const afterSeq =
          body.afterSeq ?? (await this.repository.findLastReadSeq(userId, scope.channelId));
        input.params = catchupParams(String(afterSeq));
      }
      // The spent days first: a request they refuse must not count against the limit of ten minutes,
      // and their wait is the longer one. The shared day before the caller's own (UL-1074): it holds
      // for everybody and counts nothing.
      const refusal = (await this.spentDayRefusal(priority)) ?? (await this.dailyRefusal(input));
      if (refusal) {
        // The same request sent twice at once: the other one may have been stored meanwhile.
        earlier = await this.repository.findByClientRequestId(userId, body.clientRequestId);
        if (!earlier) throw refusal;
      }
    }
    const { row, created } = earlier
      ? { row: earlier, created: false }
      : await this.storeReserved(input);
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
    // Not for a RUNNING one: a call may be on its way, and only its run learns what it cost.
    if (cancelledFrom === 'QUEUED') await this.budget.settleRequest(this.repository, requestId);
    return toAiRequest(row);
  }

  /**
   * Cancels every unfinished request of an account that was closed (UL-565). The worker refuses a
   * closed account before each model call anyway; this also stops the answer being written now.
   * Never throws: the account is closed already.
   */
  async cancelAllOf(userId: string): Promise<void> {
    try {
      for (const id of await this.repository.listOpenIdsOf(userId)) {
        await this.cancelRequest(id, userId).catch((error: unknown) => {
          // It finished meanwhile.
          if (error instanceof HttpException && error.getStatus() === 409) return;
          this.logger.warn(`AI request ${id} was not cancelled: ${String(error)}`);
        });
      }
    } catch (error) {
      this.logger.warn(`AI requests of user ${userId} were not cancelled: ${String(error)}`);
    }
  }

  /**
   * The request as its author may read it now. The answer is a copy of what its scope and its
   * sources say, so it goes with the right to read the scope (lead's decision 2026-12-22) and every
   * source of its prompt, cited or not: without it the request stays `DONE` with no `result`.
   * Nothing is erased, so regained access shows it again.
   *
   * The rights are read last, after every text that is shown (`AiCitationAccess.load`), and the
   * lists once for all sources and citations.
   */
  private async view(row: AiRequestRow): Promise<AiRequest> {
    const request = toAiRequest(row);
    if (request.result === null) return request;
    const hidden = { ...request, result: null };
    const readScope = readStoredAnswer(row.result)?.readScope ?? null;
    // It does not say what it was written from: only a scope of one channel answers for it.
    if (readScope === null && row.channelId === null) return hidden;

    const citationsFor = await this.citations.load(request.result.citations);
    if (!(await this.scopeAccess.canStillRead(row.userId, row))) return hidden;
    const readable = await this.scopeAccess.listReadable(row.userId, row.workspaceId);
    if (readScope !== null && !canReadSources(readScope, readable)) return hidden;
    return { ...request, result: { ...request.result, citations: citationsFor(readable) } };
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
    return spentDay(
      AI_QUOTA_EXHAUSTED_CODE,
      gate.retryInMs,
      gate.resetAt ?? Date.now() + gate.retryInMs,
    );
  }

  /**
   * Counts a new request in the day of its author and of the workspace, both its tokens (UL-386) and
   * itself (UL-1074), or says which limit is reached; then nothing is counted. Every
   * priority: these limits bound what one person takes from the others, and waiting does not bring it
   * back. Without Redis nobody knows what is left, and the request could not be queued either: 503.
   */
  private async dailyRefusal({
    id,
    userId,
    workspaceId,
    kind,
  }: NewAiRequest & { id: string }): Promise<HttpException | null> {
    let decision: AiBudgetDecision;
    try {
      decision = await this.budget.reserve(
        { id, userId, workspaceId, tokens: reserveTokensOf(kind) },
        this.settings.get('ai.token_budgets'),
        this.settings.get('ai.user_limits'),
      );
    } catch (error) {
      this.logger.warn(`AI token budget was not read: ${String(error)}`);
      // Only the answer may be lost: then a request that never was is counted.
      await this.budget.release(id);
      throw apiError(503, 'service.unavailable');
    }
    if (decision.allowed) return null;
    return spentDay(
      DAILY_LIMIT_CODES[decision.limit][decision.spent],
      decision.retryAfterMs,
      decision.resetAt,
    );
  }

  /**
   * Stores a request that is counted in the day. It is uncounted at once when it has no row of its
   * own, and only then: a row that was stored before the error is found by the next send, and runs.
   */
  private async storeReserved(
    input: NewAiRequest & { id: string },
  ): Promise<{ row: AiRequestRow; created: boolean }> {
    let mayBeStored = false;
    try {
      await this.enforceRequestLimit(input.userId);
      mayBeStored = true;
      const stored = await this.repository.insertOrFind(input);
      mayBeStored = stored.created;
      return stored;
    } catch (error) {
      if (mayBeStored) mayBeStored = await this.isStored(input.id);
      throw error;
    } finally {
      if (!mayBeStored) await this.budget.release(input.id);
    }
  }

  /** Also true when nobody can say: a reservation too many ends with its day. */
  private async isStored(id: string): Promise<boolean> {
    return this.repository.findSpent(id).then(
      (row) => row !== null,
      () => true,
    );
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

const DAILY_LIMIT_CODES = {
  TOKENS: {
    USER: AI_TOKEN_BUDGET_EXHAUSTED_CODE,
    WORKSPACE: AI_WORKSPACE_TOKEN_BUDGET_EXHAUSTED_CODE,
  },
  REQUESTS: {
    USER: AI_DAILY_REQUESTS_EXHAUSTED_CODE,
    WORKSPACE: AI_WORKSPACE_DAILY_REQUESTS_EXHAUSTED_CODE,
  },
} as const;

/** The 429 of a limit that comes back at `resetAt`, whichever it is. */
function spentDay(
  code: (
    AiQuotaExhaustedResponse | AiTokenBudgetExhaustedResponse | AiDailyRequestsExhaustedResponse
  )['code'],
  retryAfterMs: number,
  resetAt: number,
): HttpException {
  const body = {
    statusCode: 429,
    code,
    message: errorMessage(code),
    error: statusText(429),
    retryAfterMs: Math.max(1, Math.ceil(retryAfterMs)),
    resetAt: new Date(resetAt).toISOString(),
  } satisfies Omit<AiQuotaExhaustedResponse, 'code'> & { code: string };
  return new HttpException(body, 429);
}

/**
 * Which scope a kind takes. Task drafts read one thread, and only of a project's channel: a direct
 * message has no project whose members could take the tasks. A catch-up reads one channel; like the
 * search index, it sends no direct or group conversation to an outside provider (UL-405).
 */
function kindAcceptsScope(kind: CreateAiRequest['kind'], scope: AskedAiScope): boolean {
  const { projectId, rootMessageId, channelType } = scope;
  if (kind === 'TASKS') return rootMessageId !== null && projectId !== null;
  if (kind === 'CATCHUP') {
    return rootMessageId === null && (channelType === 'PUBLIC' || channelType === 'PRIVATE');
  }
  return true;
}

function assertKindAcceptsScope(kind: CreateAiRequest['kind'], scope: AskedAiScope): void {
  if (kindAcceptsScope(kind, scope)) return;
  const response: ValidationErrorResponse = {
    statusCode: 400,
    code: 'validation.failed',
    message: errorMessage('validation.failed'),
    issues: [fieldConflictIssue('scope', 'validation.invalid_value')],
  };
  throw new BadRequestException(response);
}

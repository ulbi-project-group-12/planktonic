import { randomUUIDv7 } from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { BadRequestException, HttpException, Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  type AiRequest,
  type CreateAiRequest,
  errorMessage,
  fieldConflictIssue,
  type ValidationErrorResponse,
} from '@app/contracts';
import { apiError } from '../../core/errors/api-error.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { RateLimiter } from '../../core/rate-limit/rate-limiter.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import { chatGateOf } from './ai-chat-gate.js';
import { AiCancelBus } from './ai-cancel.bus.js';
import { AiGateWaiters } from './ai-gate-waiters.js';
import { AiCitationAccess } from './ai-citation-access.js';
import { AiModelRest } from './ai-model-rest.js';
import {
  AI_GENERATE_JOB,
  AI_KIND_PRIORITY,
  AI_PRIORITY,
  AI_QUEUE_MAX_WAIT_MS,
  type AiGenerateJob,
  aiGenerateJobOptions,
  type AiPriority,
} from './ai-priority.js';
import { dailyRefusal, enforceAiRequestLimit, spentDayRefusal } from './ai-request-limits.js';
import { catchupParams } from './ai-request-params.js';
import { publishAiStatus, queuePlace, toAiRequest } from './ai-request-view.js';
import {
  type AiRequestRow,
  AiRequestsRepository,
  type NewAiRequest,
} from './ai-requests.repository.js';
import { aiOffered } from './ai-switch.js';
import { AiScopeAccess, type AskedAiScope, canReadSources } from './ai-scope-access.js';
import { readStoredAnswer } from './ai-stored-answer.js';
import { AiTokenBudget } from './ai-token-budget.js';
import { ProviderGate } from './provider-gate.js';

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
    private readonly waiters: AiGateWaiters,
    private readonly modelRest: AiModelRest,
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
      if (!aiOffered(this.settings)) throw apiError(503, 'ai.disabled');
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
      const { workspaceId } = scope;
      const chat = chatGateOf(workspaceId, await this.repository.findOwnProvider(workspaceId));
      const refusal =
        // Other priorities are stored and wait for the next day.
        (priority === AI_PRIORITY.INTERACTIVE
          ? await spentDayRefusal(this.gate, chat, priority, AI_QUEUE_MAX_WAIT_MS)
          : null) ?? (await dailyRefusal(this.budget, this.settings, input, chat));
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
    const place = await queuePlace(this.repository, this.gate, row, async () =>
      Math.max(...(await Promise.all([this.modelRest.leftMs(), this.sleepOf(requestId)]))),
    );
    return toAiRequest(row, place);
  }

  /**
   * How long the job of a request still sleeps for overloaded models. Nothing wakes it earlier, also
   * when a model is back before.
   */
  private async sleepOf(requestId: string): Promise<number> {
    const gate = (await this.queue.getJob(requestId))?.data.gate;
    return gate?.key === null ? (gate.until ?? 0) - Date.now() : 0;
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
      this.waiters.lineShortened();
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
    // It tells that something was deleted: for who reads the channel now, as the worker asked then.
    if (
      request.error?.code === 'ai.source_gone' &&
      (await this.scopeAccess.stateOf(row.userId, row)) === 'denied'
    ) {
      return toAiRequest({ ...row, errorCode: 'ai.generation_failed' });
    }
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
   * Stores a request that is counted in the day. It is uncounted at once when it has no row of its
   * own, and only then: a row that was stored before the error is found by the next send, and runs.
   */
  private async storeReserved(
    input: NewAiRequest & { id: string },
  ): Promise<{ row: AiRequestRow; created: boolean }> {
    let mayBeStored = false;
    try {
      await enforceAiRequestLimit(this.limiter, this.settings, input.userId);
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

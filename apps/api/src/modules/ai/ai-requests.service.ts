import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import type { AiRequest, CreateAiRequest } from '@app/contracts';
import { apiError } from '../../core/errors/api-error.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { AiCancelBus } from './ai-cancel.bus.js';
import {
  AI_GENERATE_JOB,
  AI_KIND_PRIORITY,
  type AiGenerateJob,
  aiGenerateJobOptions,
  type AiPriority,
} from './ai-priority.js';
import { publishAiStatus, toAiRequest } from './ai-request-view.js';
import { AiRequestsRepository } from './ai-requests.repository.js';
import { AiScopeAccess } from './ai-scope-access.js';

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
    @InjectQueue(QUEUES.aiGenerate) private readonly queue: Queue<AiGenerateJob>,
  ) {}

  async createRequest(body: CreateAiRequest, userId: string): Promise<AiRequest> {
    const scope = await this.scopeAccess.resolve(userId, body.scope);
    const priority = AI_KIND_PRIORITY[body.kind];
    const { row, created } = await this.repository.insertOrFind({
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
    return toAiRequest(row);
  }

  async getRequest(requestId: string, userId: string): Promise<AiRequest> {
    const row = await this.repository.findOwn(requestId, userId);
    if (!row) throw apiError(404, 'ai.request_not_found');
    return toAiRequest(row);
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

import { Processor } from '@nestjs/bullmq';
import { Inject } from '@nestjs/common';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';
import { MetricsService } from '../../../core/metrics/metrics.service.js';
import { QUEUES } from '../../../core/queue/queue-names.js';
import { QueueProcessor } from '../../../core/queue/queue-processor.js';
import { SettingsService } from '../../../core/settings/settings.service.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AiEmbedFailedError, AiEmbedResponseInvalidError } from '../ai-errors.js';
import { AI_EMBED_GATE_KEY, ProviderGateBusyError } from '../provider-gate.js';
import { AiChunkWriteError } from './ai-chunk.repository.js';
import { AI_INDEX_JOBS, type AiIndexJobHandler, type AiIndexResult } from './ai-index-job.js';

/** Spreads the jobs that wake for the same window. */
const DELAY_JITTER_MS = 250;

/**
 * Worker side of `ai.index` (UL-387): keeps the search index `ai_chunks` in step with its sources.
 * A handler per job name does the work; this class decides whether and when a job runs.
 *
 * - Without the EMBED_* variables, or with `ai.enabled` off, a job ends `DISABLED` and nothing
 *   leaves the server.
 * - While the provider gate is closed the job moves to the delayed set and spends no attempt.
 * - An answer that cannot be stored, or a request the provider refuses for good, is not retried: the
 *   next one would be billed for the same result.
 *
 * A job's data, result and failure reason stay in Redis for days: ids and numbers only.
 */
@Processor(QUEUES.aiIndex, { concurrency: 2 })
export class AiIndexProcessor extends QueueProcessor {
  private readonly handlers: ReadonlyMap<string, AiIndexJobHandler>;

  constructor(
    @Inject(AI_INDEX_JOBS) handlers: readonly AiIndexJobHandler[],
    private readonly embedder: AiEmbedder,
    private readonly settings: SettingsService,
    private readonly metrics: MetricsService,
  ) {
    super();
    this.handlers = new Map(handlers.map((handler) => [handler.job, handler]));
  }

  async process(job: Job<Record<string, string>>, token?: string): Promise<AiIndexResult> {
    const enabled = () => this.embedder.configured && this.settings.get('ai.enabled');
    if (!enabled()) return { outcome: 'DISABLED' };
    const handler = this.handlers.get(job.name);
    if (!handler) throw new UnrecoverableError(`AI index: no handler for the job ${job.name}`);

    let result: AiIndexResult;
    try {
      result = await handler.run({
        data: job.data,
        save: (data) => job.updateData(data),
        enabled,
      });
    } catch (error) {
      if (error instanceof ProviderGateBusyError) {
        const jitter = Math.floor(Math.random() * DELAY_JITTER_MS);
        await job.moveToDelayed(Date.now() + error.retryInMs + jitter, token);
        this.metrics.aiGateDelayed.inc({ key: AI_EMBED_GATE_KEY, reason: error.reason });
        throw new DelayedError();
      }
      if (isPermanent(error)) throw new UnrecoverableError(error.message);
      throw error;
    }
    if (result.outcome !== 'PAUSED') return result;
    await job.moveToDelayed(Date.now(), token);
    throw new DelayedError();
  }
}

/**
 * A 408 or a 5xx may pass, and so may a request without an answer unless we cancelled it; any other
 * status will not. A 429 gets here only as a spent quota: the gate takes the rest.
 */
function isPermanent(error: unknown): error is Error {
  if (error instanceof AiEmbedResponseInvalidError) return true;
  if (error instanceof AiChunkWriteError) return error.permanent;
  if (!(error instanceof AiEmbedFailedError)) return false;
  const { kind, status } = error;
  if (status === undefined) return kind === 'APIUserAbortError';
  return status < 500 && status !== 408;
}

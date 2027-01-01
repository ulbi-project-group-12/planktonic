import { Processor } from '@nestjs/bullmq';
import { Inject } from '@nestjs/common';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';
import { MetricsService } from '../../../core/metrics/metrics.service.js';
import { QUEUES } from '../../../core/queue/queue-names.js';
import { QueueProcessor } from '../../../core/queue/queue-processor.js';
import { SettingsService } from '../../../core/settings/settings.service.js';
import { AiEmbedder } from '../ai-embedder.js';
import { AiEmbedFailedError, AiEmbedResponseInvalidError } from '../ai-errors.js';
import { AiDisabledError, aiSwitchNow, aiSwitchState, AiSwitchUnknownError } from '../ai-switch.js';
import { sleepAtGate } from '../gate-sleep.js';
import {
  AI_EMBED_GATE_KEY,
  ProviderGate,
  ProviderGateBusyError,
  type ProviderGateReason,
} from '../provider-gate.js';
import {
  AI_INDEX_JOBS,
  type AiIndexJobHandler,
  AiIndexNothingStoredError,
  type AiIndexResult,
} from './ai-index-job.js';

/** Spreads the jobs that wake for the same window. */
const DELAY_JITTER_MS = 250;

/** How long a job waits when the worker cannot tell whether AI is switched on. */
const SETTINGS_WAIT_MS = 5_000;

/**
 * Worker side of `ai.index` (UL-387): keeps the search index `ai_chunks` in step with its sources.
 * A handler per job name does the work; this class decides whether and when a job runs.
 *
 * - Without the EMBED_* variables, or with `ai.enabled` off, a job ends `DISABLED` and nothing
 *   leaves the server.
 * - The switch is asked again right before every call. When the settings were not read within the
 *   last minute (ADR-0007), nothing more is sent: the job waits in the delayed set, spends no
 *   attempt and goes on where it was.
 * - While the provider gate is closed the job moves to the delayed set and spends no attempt, until
 *   the gate opens or is released (`AiGateWaiters`).
 * - An answer that cannot be stored, or a request the provider refuses for good, is not retried:
 *   the next one would be billed for the same result.
 *
 * A job is run again after up to 3 stalls: BullMQ's own limit of 1 would fail it unrun after a second
 * crash, and changes that count on it (UL-388) with it. The handlers can repeat their work.
 *
 * A job's data, result and failure reason stay in Redis for days: ids, numbers and the model's
 * name only.
 */
@Processor(QUEUES.aiIndex, { concurrency: 2, maxStalledCount: 3 })
export class AiIndexProcessor extends QueueProcessor {
  private readonly handlers: ReadonlyMap<string, AiIndexJobHandler>;

  constructor(
    @Inject(AI_INDEX_JOBS) handlers: readonly AiIndexJobHandler[],
    private readonly embedder: AiEmbedder,
    private readonly settings: SettingsService,
    private readonly metrics: MetricsService,
    private readonly gate: ProviderGate,
  ) {
    super();
    this.handlers = new Map(handlers.map((handler) => [handler.job, handler]));
  }

  async process(job: Job<Record<string, string>>, token?: string): Promise<AiIndexResult> {
    if (!this.embedder.configured) return { outcome: 'DISABLED' };
    // Here as well, so that a job that waits for the settings takes no slot of the provider.
    const aiSwitch = await aiSwitchState(this.settings);
    if (aiSwitch === 'unknown') return this.waitForSettings(job, token);
    if (aiSwitch === 'off') return { outcome: 'DISABLED' };
    const handler = this.handlers.get(job.name);
    if (!handler) throw new UnrecoverableError(`AI index: no handler for the job ${job.name}`);

    // Before the gate is asked: a release after this is then seen once the job sleeps.
    const epoch = await this.gate.epoch(AI_EMBED_GATE_KEY);
    let result: AiIndexResult;
    try {
      result = await handler.run({
        data: job.data,
        save: (data) => job.updateData(data),
        confirmSend: async () => {
          requireOn(await aiSwitchState(this.settings));
        },
        confirmSendNow: () => {
          requireOn(aiSwitchNow(this.settings));
        },
      });
    } catch (error) {
      if (error instanceof ProviderGateBusyError) {
        const jitter = Math.floor(Math.random() * DELAY_JITTER_MS);
        return await this.delay(job, token, error.retryInMs + jitter, {
          reason: error.reason,
          epoch,
        });
      }
      if (error instanceof AiSwitchUnknownError) return await this.waitForSettings(job, token);
      if (isPermanent(error)) throw new UnrecoverableError(error.message);
      throw error;
    }
    return result.outcome === 'PAUSED' ? this.delay(job, token, 0) : result;
  }

  private waitForSettings(job: Job, token: string | undefined): Promise<never> {
    this.logger.warn(
      `Job ${job.id ?? 'unknown'}: the system settings could not be read within the last minute, so nothing more is sent; next try in ${String(SETTINGS_WAIT_MS / 1000)} s`,
    );
    return this.delay(job, token, SETTINGS_WAIT_MS);
  }

  /** Puts the job back without spending an attempt; BullMQ learns it from the DelayedError. */
  private async delay(
    job: Job,
    token: string | undefined,
    ms: number,
    closed?: { reason: ProviderGateReason; epoch: string | null },
  ): Promise<never> {
    const asked = closed ? { key: AI_EMBED_GATE_KEY, epoch: closed.epoch } : null;
    await sleepAtGate(job, token, ms, this.gate, asked);
    if (closed) {
      this.metrics.aiGateDelayed.inc({ key: AI_EMBED_GATE_KEY, reason: closed.reason });
    }
    throw new DelayedError();
  }
}

function requireOn(state: ReturnType<typeof aiSwitchNow>): void {
  if (state === 'off') throw new AiDisabledError();
  if (state === 'unknown') throw new AiSwitchUnknownError();
}

/**
 * The status decides first: a time limit can also end the reading of a 400. A 408 or a 5xx may
 * pass, any other status will not; without a status only our own cancel is final. A 429 gets here
 * only as a spent quota: the gate takes the rest.
 */
function isPermanent(error: unknown): error is Error {
  if (error instanceof AiEmbedResponseInvalidError) return true;
  if (error instanceof AiIndexNothingStoredError) return true;
  if (!(error instanceof AiEmbedFailedError)) return false;
  const { kind, status } = error;
  if (status === undefined) return kind === 'APIUserAbortError';
  return status < 500 && status !== 408;
}

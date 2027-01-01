import { InjectQueue, Processor } from '@nestjs/bullmq';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { DelayedError, type Job, type Queue } from 'bullmq';
import {
  type AiRequestErrorCode,
  STANDUP_SUMMARY_EVENT,
  type StandupSummaryStatus,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import { AI_KIND_OUTPUT_TOKENS } from '../ai/ai-context-budget.js';
import {
  type ChatGate,
  chatGateOf,
  OWN_SLOT_WAIT_MS,
  type OwnProviderPlace,
  OwnProviderSlots,
} from '../ai/ai-chat-gate.js';
import { AiAccessLostError, AiOwnSlotBusyError, AiRunLostError } from '../ai/ai-errors.js';
import {
  type AiFailure,
  AiTokensSpentError,
  classifyAiFailure,
  isUnmetered,
  rootOf,
  spentTokens,
} from '../ai/ai-failure.js';
import { AiModelChain } from '../ai/ai-model-chain.js';
import { AI_GENERATION_TIMEOUT_MS, AI_KIND_PRIORITY } from '../ai/ai-priority.js';
import type { AiTokens } from '../ai/ai-requests.repository.js';
import {
  aiSwitchNow,
  aiSwitchState,
  AiDisabledError,
  AiSwitchUnknownError,
} from '../ai/ai-switch.js';
import { AiTokenBudget, reserveTokensOf } from '../ai/ai-token-budget.js';
import { countInDay } from '../ai/ai-request-limits.js';
import { sleepAtGate, wakeIfElsewhere } from '../ai/gate-sleep.js';
import { ProviderGate, ProviderGateBusyError } from '../ai/provider-gate.js';
import { endedByAbort, untilAborted } from '../ai/until-aborted.js';
import { maySummarize, type SummaryPlace } from './standup-summary-access.js';
import { settleOverdueStarts, summaryBudgetId } from './standup-summary-budget.js';
import {
  STANDUP_SUMMARY_LAST_START_MS,
  STANDUP_SUMMARY_SWEEP_EVERY_MS,
  STANDUP_SUMMARY_SWEEP_JOB,
  STANDUP_SUMMARY_SWEEP_RESCHEDULE_MS,
  STANDUP_SUMMARY_SWEEP_SCHEDULER_ID,
  type StandupSummaryJob,
} from './standup-summary-job.js';
import {
  buildStandupSummaryPrompt,
  checkedSections,
  type StandupSummaryPrompt,
  standupSummaryAnswerSchema,
  type SummaryAnswer,
} from './standup-summary.prompt.js';
import { type StandupSummaryRow, StandupSummaryRepository } from './standup-summary.repository.js';

/** How a job ended; its return value, for logs and tests. */
export type StandupSummarizeResult = 'READY' | 'NONE' | 'ERROR' | 'SKIPPED' | 'SWEPT';

/** Spreads the jobs that wake for the same window of the gate. */
const DELAY_JITTER_MS = 250;
/** How long a job waits for a worker that cannot tell what the settings say now. */
const SETTINGS_WAIT_MS = 5_000;
/** How many of the 2 jobs of a worker may ask the own providers of workspaces at once. */
const OWN_PROVIDER_JOBS = 1;

/** Every answer of the day has gone since the press. */
class NoAnswersError extends Error {}

/** One start and what it has spent so far, its earlier attempts included. */
interface Work {
  row: StandupSummaryRow;
  requestedById: string;
  place: SummaryPlace;
  spent: AiTokens;
  /** The claim this run has made, or may have made: its answer can be lost. */
  claimedAt: Date | null;
  /** The claim is certain: then only this run knows what the start costs. */
  owned: boolean;
  /** Where it waits: at the gate of its workspace's own provider (UL-950) or at the shared one. */
  chat: ChatGate;
  /** Its place among the jobs that ask own providers; taken once it needs one. */
  slot: OwnProviderPlace;
  /** The releases of the gate before it was asked: one after that wakes the job. */
  epoch: string | null;
}

/**
 * Worker side of the standup summary (UL-407). The row decides, not the job:
 *
 * - Only a PENDING row with the token of the job is worked on, so a late or repeated job writes
 *   nothing. `started_at` is the claim: a job that finds it set follows a run that died, whose call
 *   may have been paid for, and ends the start as failed.
 * - The answers are read right before each model is asked, and then the rights of who pressed, the
 *   token and the switch `ai.enabled`. They are compared again when the result is stored.
 * - While the provider gate is closed, or nobody knows the switch, the job sleeps without spending an
 *   attempt, until the last moment a start may begin: `ai.queue_timeout`. Once a model was called, the
 *   same spends the attempt. A release of the gate ends the sleep early (`AiGateWaiters`).
 * - The last failure is always stored. A dead worker's start counts as failed after its time.
 * - The daily limits (UL-1114): the reservation of the press is settled once the start has ended, by
 *   its run if it had one, also when the row was taken from it, and otherwise by whoever ended it.
 *   Going back to wait keeps it. The run that died never told its cost, so its reservation stays.
 * - Every 5 minutes the job `sweep` ends the starts whose own job was lost, and settles them.
 * - No text of an answer, and nothing the model said, goes to the log, the job or an error.
 */
@Processor(QUEUES.standupSummarize, { concurrency: 2 })
export class StandupSummarizeProcessor
  extends QueueProcessor
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private timer: NodeJS.Timeout | undefined;
  private readonly ownSlots = new OwnProviderSlots(OWN_PROVIDER_JOBS);

  constructor(
    private readonly repository: StandupSummaryRepository,
    private readonly access: AccessService,
    private readonly chain: AiModelChain,
    private readonly gate: ProviderGate,
    private readonly settings: SettingsService,
    private readonly budget: AiTokenBudget,
    private readonly realtime: RealtimePublisher,
    @InjectQueue(QUEUES.standupSummarize) private readonly queue: Queue,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    this.schedule();
    this.timer = setInterval(() => {
      this.schedule();
    }, STANDUP_SUMMARY_SWEEP_RESCHEDULE_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  private schedule(): void {
    // Not awaited: startup must not wait for an unreachable Redis (AiRequestSweepProcessor).
    this.queue
      .upsertJobScheduler(
        STANDUP_SUMMARY_SWEEP_SCHEDULER_ID,
        { every: STANDUP_SUMMARY_SWEEP_EVERY_MS },
        { name: STANDUP_SUMMARY_SWEEP_JOB },
      )
      .catch((error: unknown) => {
        this.logger.error(
          `Could not schedule the standup summary sweep: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  async process(job: Job<StandupSummaryJob>, token?: string): Promise<StandupSummarizeResult> {
    if (job.name === STANDUP_SUMMARY_SWEEP_JOB) {
      const ended = await settleOverdueStarts(this.repository, this.budget);
      if (ended > 0) this.logger.warn(`Ended ${String(ended)} standup summaries with a lost job`);
      return 'SWEPT';
    }
    const { runId, runToken } = job.data;
    const row = await this.repository.find(runId);
    if (row?.status !== 'PENDING' || row.runToken !== runToken) {
      return 'SKIPPED';
    }
    const channelId = row.run.threadRoot?.channelId;
    const spent = { model: null, tokensIn: row.tokensIn, tokensOut: row.tokensOut };
    if (channelId === undefined || row.requestedById === null) {
      return this.fail(
        { row, spent, claimedAt: null, owned: false },
        channelId,
        'ai.generation_failed',
      );
    }
    const { projectId, project } = row.run.config;
    const chat = chatGateOf(project.workspaceId, project.workspace.aiSettings);
    const work: Work = {
      chat,
      slot: this.ownSlots.placeOf(project.workspaceId),
      epoch: await this.gate.epoch(chat.key),
      row,
      requestedById: row.requestedById,
      place: { workspaceId: project.workspaceId, projectId, channelId },
      spent,
      claimedAt: null,
      owned: false,
    };
    try {
      return await this.run(job, token, work);
    } catch (error) {
      if (error instanceof DelayedError || !isLastAttempt(job)) throw error;
      const why = error instanceof Error ? error.name : 'unknown';
      this.logger.warn(`Standup summary of ${runId}: its last attempt failed (${why})`);
      return await this.fail(work, channelId, 'ai.generation_failed');
    } finally {
      work.slot.leave();
    }
  }

  private async run(
    job: Job<StandupSummaryJob>,
    token: string | undefined,
    work: Work,
  ): Promise<StandupSummarizeResult> {
    const { row, place } = work;
    if (row.startedAt !== null) {
      return this.fail(work, place.channelId, 'ai.generation_failed');
    }
    const aiSwitch = await aiSwitchState(this.settings);
    if (aiSwitch === 'off') return this.fail(work, place.channelId, 'ai.disabled');
    if (Date.now() > lastStartOf(row)) {
      return this.fail(work, place.channelId, 'ai.queue_timeout');
    }
    if (aiSwitch === 'unknown') return this.sleep(job, token, work, SETTINGS_WAIT_MS);
    if (work.chat.own && !work.slot.take()) {
      return this.sleep(job, token, work, OWN_SLOT_WAIT_MS);
    }
    return this.start(job, token, work);
  }

  private async start(
    job: Job<StandupSummaryJob>,
    token: string | undefined,
    work: Work,
  ): Promise<StandupSummarizeResult> {
    const { row, chat } = work;
    // Asked before the claim: a job that cannot run now reads no answers.
    const gate = await this.gate.peek(chat.key, AI_KIND_PRIORITY.STANDUP, {
      limits: chat.limits,
    });
    if (!gate.allowed) return this.sleep(job, token, work, gate.retryInMs);

    const startedAt = new Date();
    // Before the claim: should only its answer be lost, the failure still finds the row.
    work.claimedAt = startedAt;
    try {
      work.owned = await this.repository.claim(row, startedAt);
    } catch (error) {
      // It may have been stored. Nothing was sent yet, so it is given back: the next attempt would
      // take it for the claim of a run that died.
      await this.repository.putBack(row, work.spent, startedAt).catch(() => false);
      throw error;
    }
    if (!work.owned) return 'SKIPPED';
    return this.generate(job, token, work, startedAt);
  }

  /** Puts the job off without spending an attempt, no longer than its start may wait. */
  private async sleep(
    job: Job<StandupSummaryJob>,
    token: string | undefined,
    { row, chat, epoch, place: { workspaceId } }: Work,
    waitMs: number,
  ): Promise<never> {
    const ms = waitMs + Math.floor(Math.random() * DELAY_JITTER_MS);
    const leftMs = lastStartOf(row) + 1 - Date.now();
    await sleepAtGate(job, token, Math.min(ms, leftMs), this.gate, {
      key: chat.key,
      epoch,
    });
    await wakeIfElsewhere(job, async () => {
      const stored = await this.repository.findOwnProvider(workspaceId);
      return chatGateOf(workspaceId, stored).key !== chat.key;
    });
    throw new DelayedError();
  }

  private async generate(
    job: Job<StandupSummaryJob>,
    token: string | undefined,
    work: Work,
    startedAt: Date,
  ): Promise<StandupSummarizeResult> {
    const { row, place } = work;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      controller.abort();
    }, AI_GENERATION_TIMEOUT_MS);
    const before = work.spent;
    let answers: SummaryAnswer[] = [];
    let prompt: StandupSummaryPrompt | undefined;
    // Remembered here: the model chain may wrap the error, which then says nothing by its class.
    let stopped = null as 'off' | 'unknown' | null;
    // A model of the chain was let through: what follows may be a failure after a paid call.
    let sent = false;
    const prepare = async () => {
      answers = await this.repository.listAnswers(row.runId);
      prompt = buildStandupSummaryPrompt(answers);
      if (!(await maySummarize(this.access, work.requestedById, place))) {
        throw new AiAccessLostError();
      }
      if (!(await this.repository.isRunning(row, startedAt))) throw new AiRunLostError();
      if (prompt.used.length === 0) throw new NoAnswersError();
      // From memory and last: nothing waits between it and the send.
      const now = aiSwitchNow(this.settings);
      if (now === 'on') return;
      stopped = now;
      throw now === 'off' ? new AiDisabledError() : new AiSwitchUnknownError();
    };
    try {
      const run = this.chain.chat({
        workspaceId: place.workspaceId,
        messages: () => {
          // Asked for after the last look of the chain, which comes after `beforeSend`.
          sent = true;
          return prompt?.messages ?? [];
        },
        schema: standupSummaryAnswerSchema,
        schemaName: 'standup_summary',
        priority: AI_KIND_PRIORITY.STANDUP,
        askedAt: row.requestedAt,
        deadlineAt: performance.now() + AI_GENERATION_TIMEOUT_MS,
        maxOutputTokens: AI_KIND_OUTPUT_TOKENS.STANDUP,
        signal,
        countIn: async (own) => {
          // The workspace may have got its provider after this job was let in for the shared one.
          if (own) work.slot.require();
          await countInDay(
            this.budget,
            this.settings,
            {
              id: summaryBudgetId(row.runToken),
              userId: work.requestedById,
              workspaceId: place.workspaceId,
              kind: 'STANDUP',
            },
            own,
            before.tokensIn + before.tokensOut,
            () => untilAborted(signal, this.repository.isRunning(row, startedAt)),
          );
        },
        beforeSend: () => untilAborted(signal, prepare()),
      });
      const { data, ...usage } = await endedByAbort(signal, run);
      work.spent = await this.charged(row, before, usage);
      if (signal.aborted) {
        return await this.fail(work, place.channelId, 'ai.provider_timeout');
      }
      const sections = prompt ? checkedSections(data, prompt) : null;
      if (!prompt || !sections) {
        return await this.fail(work, place.channelId, 'ai.generation_failed');
      }
      return await this.store(work, sections, sourcesOf(answers, prompt));
    } catch (error) {
      // After the answer the tokens are counted already, and the error knows nothing of them.
      const answered = work.spent !== before;
      if (!answered) work.spent = await this.charged(row, before, spentTokens(error));
      return await this.failed(job, token, work, {
        error,
        stopped,
        sent,
        answered,
        timedOut: signal.aborted,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async store(
    { row, place, spent }: Work,
    sections: NonNullable<ReturnType<typeof checkedSections>>,
    sources: StandupSummaryRow['sources'],
  ): Promise<StandupSummarizeResult> {
    const outcome = await this.repository.store(
      row,
      place.channelId,
      { sections, sources, at: new Date() },
      spent,
    );
    await this.settle(row, spent);
    if (outcome === 'lost') return 'SKIPPED';
    // An answer changed during the call: its old words must not come back.
    const status = outcome === 'stored' ? 'READY' : 'NONE';
    await this.announce(row, place.channelId, status);
    return status;
  }

  private async failed(
    job: Job<StandupSummaryJob>,
    token: string | undefined,
    work: Work,
    how: {
      error: unknown;
      stopped: 'off' | 'unknown' | null;
      sent: boolean;
      answered: boolean;
      timedOut: boolean;
    },
  ): Promise<StandupSummarizeResult> {
    const { row, place, spent } = work;
    const { channelId } = place;
    const cause = rootOf(how.error);
    // The last look of the model chain may find the switch as well.
    const stopped =
      cause instanceof AiDisabledError
        ? 'off'
        : cause instanceof AiSwitchUnknownError
          ? 'unknown'
          : how.stopped;
    if (how.timedOut) return this.fail(work, channelId, 'ai.provider_timeout');
    if (cause instanceof AiRunLostError) {
      await this.settle(row, spent);
      return 'SKIPPED';
    }
    if (cause instanceof NoAnswersError) {
      const dropped = await this.repository.drop(row);
      await this.settle(row, spent);
      if (dropped) await this.announce(row, channelId, 'NONE');
      return dropped ? 'NONE' : 'SKIPPED';
    }
    if (stopped === 'off') return this.fail(work, channelId, 'ai.disabled');
    // Free only when this run has cost nothing: going back after a paid call could pay for it without
    // end. The tokens do not tell, as an answer without `usage` counts none.
    const paid = how.error instanceof AiTokensSpentError ? how.error : null;
    const busy = cause instanceof ProviderGateBusyError ? cause : null;
    const unknown = stopped === 'unknown';
    const noSlot = cause instanceof AiOwnSlotBusyError;
    let waitMs: number | null = null;
    if (busy && !paid) waitMs = busy.retryInMs;
    else if (noSlot && !paid) waitMs = OWN_SLOT_WAIT_MS;
    else if (unknown && !how.sent) waitMs = SETTINGS_WAIT_MS;
    const failure: AiFailure = how.answered
      ? { code: 'ai.generation_failed', retryable: false }
      : busy || unknown
        ? // The attempt is spent, and a bad answer is not bought twice.
          { code: 'ai.generation_failed', retryable: paid?.final !== true }
        : classifyAiFailure(how.error);
    if (waitMs === null && (!failure.retryable || isLastAttempt(job))) {
      return this.fail(work, channelId, failure.code);
    }
    if (!(await this.repository.putBack(row, spent, work.claimedAt))) {
      await this.settle(row, spent);
      return 'SKIPPED';
    }
    work.claimedAt = null;
    work.owned = false;
    if (waitMs !== null) return this.sleep(job, token, work, waitMs);
    // A fresh error: the provider's message may echo the prompt, and BullMQ stores the reason.
    throw new Error(`Standup summary of ${row.runId} failed (${failure.code}), retrying`);
  }

  private async fail(
    { row, spent, claimedAt, owned }: Pick<Work, 'row' | 'spent' | 'claimedAt' | 'owned'>,
    channelId: string | undefined,
    code: AiRequestErrorCode,
  ): Promise<StandupSummarizeResult> {
    const moved = await this.repository.fail(row, code, spent, claimedAt ?? row.startedAt);
    // Not one that another run has claimed: that run may still live, and settles itself.
    if (owned || (moved && row.startedAt === null)) await this.settle(row, spent);
    if (!moved) return 'SKIPPED';
    this.logger.warn(`Standup summary of ${row.runId} failed: ${code}`);
    if (channelId !== undefined) await this.announce(row, channelId, 'ERROR');
    return 'ERROR';
  }

  /**
   * What the start has spent with this run. When that is not known its reservation is kept, before
   * the row moves; should Redis not confirm that, the row counts a whole reservation as spent.
   */
  private async charged(
    { runToken }: StandupSummaryRow,
    before: AiTokens,
    run: AiTokens,
  ): Promise<AiTokens> {
    const lost = isUnmetered(run) && !(await this.budget.keep(summaryBudgetId(runToken)));
    return {
      model: run.model,
      tokensIn: before.tokensIn + run.tokensIn + (lost ? reserveTokensOf('STANDUP') : 0),
      tokensOut: before.tokensOut + run.tokensOut,
    };
  }

  private settle({ runToken }: StandupSummaryRow, spent: AiTokens): Promise<void> {
    return this.budget.settle(summaryBudgetId(runToken), spent.tokensIn + spent.tokensOut);
  }

  /** To the people who read the thread now; a support session reads no summary. */
  private announce(
    { run }: StandupSummaryRow,
    channelId: string,
    status: StandupSummaryStatus,
  ): Promise<void> {
    return this.realtime.publishToPeople({ channelId }, STANDUP_SUMMARY_EVENT, {
      projectId: run.config.projectId,
      localDate: run.localDate,
      status,
    });
  }
}

const lastStartOf = ({ requestedAt }: StandupSummaryRow) =>
  requestedAt.getTime() + STANDUP_SUMMARY_LAST_START_MS;

function isLastAttempt(job: Job): boolean {
  return job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
}

/** Every answer of the day, those that did not fit without a number. */
function sourcesOf(
  answers: readonly SummaryAnswer[],
  { byNumber }: StandupSummaryPrompt,
): StandupSummaryRow['sources'] {
  const numbers = new Map([...byNumber].map(([n, { id }]) => [id, n]));
  return answers.map(({ messageId, version }) => ({
    messageId,
    messageVersion: version,
    n: numbers.get(messageId) ?? null,
  }));
}

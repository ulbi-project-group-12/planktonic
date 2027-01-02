import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { InjectQueue } from '@nestjs/bullmq';
import { type HttpException, Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  AI_REQUEST_ERROR_CODES,
  type AiCitation,
  type ErrorCode,
  STANDUP_SUMMARY_EVENT,
  type StandupSummary,
  StandupSummarySchema,
} from '@app/contracts';
import { AccessService, type MessageSendFacts } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import type { AttemptReceipt } from '../../core/rate-limit/rate-limit.store.js';
import { RateLimiter } from '../../core/rate-limit/rate-limiter.js';
import { rateLimitedException } from '../../core/rate-limit/user-rate-limits.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import { AiCitationAccess } from '../ai/ai-citation-access.js';
import { chatGateOf } from '../ai/ai-chat-gate.js';
import { AI_KIND_PRIORITY } from '../ai/ai-priority.js';
import { dailyRefusal, spentDayRefusal, takeAiRequestPlace } from '../ai/ai-request-limits.js';
import { AiTokenBudget } from '../ai/ai-token-budget.js';
import { ProviderGate } from '../ai/provider-gate.js';
import { storedCitation } from '../ai/sources/ai-citations.js';
import { MessagesRepository } from '../messages/messages.repository.js';
import { maySummarize } from './standup-summary-access.js';
import { aiOffered } from '../ai/ai-switch.js';
import { settleOverdueStarts, summaryBudgetId } from './standup-summary-budget.js';
import {
  STANDUP_SUMMARY_JOB,
  STANDUP_SUMMARY_LAST_START_MS,
  STANDUP_SUMMARY_MAX_WAIT_MS,
  type StandupSummaryJob,
  standupSummaryJobOptions,
} from './standup-summary-job.js';
import {
  areUnchanged,
  type StandupSummaryRow,
  StandupSummaryRepository,
  type StartRefusal,
} from './standup-summary.repository.js';
import { type StandupRunRow, StandupsRepository } from './standups.repository.js';
import { StandupsService } from './standups.service.js';

const REFUSALS = {
  // As for a day that is not there: a closed channel is not confirmed.
  hidden: [404, 'standup.run_not_found'],
  archived: [409, 'standup.summary_unavailable'],
  forbidden: [403, 'access.forbidden'],
  no_answers: [409, 'standup.summary_no_answers'],
} as const satisfies Record<StartRefusal, readonly [number, ErrorCode]>;

function refused(refusal: StartRefusal) {
  const [status, code] = REFUSALS[refusal];
  return apiError(status, code);
}

/** A day without a summary, and every day of a channel the caller cannot read. */
const NONE: StandupSummary = {
  status: 'NONE',
  sections: null,
  citations: [],
  coverage: null,
  stale: false,
  generatedAt: null,
  error: null,
  canGenerate: false,
};

/** A press that is being decided holds up the next one of the same day no longer than this. */
const TURN_WINDOW_MS = 10_000;
/** How long a press waits for its turn. It goes on without one then: the row lock still decides. */
const TURN_WAIT_MS = 3_000;
const TURN_RETRY_MS = 100;

interface Scope {
  workspaceId: string;
  projectId: string;
}

/**
 * The AI summary of a standup day (UL-407), one for all who read the day's thread. Only the worker
 * calls the model (`StandupSummarizeProcessor`).
 */
@Injectable()
export class StandupSummaryService {
  private readonly logger = new Logger(StandupSummaryService.name);

  constructor(
    private readonly standups: StandupsService,
    private readonly runs: StandupsRepository,
    private readonly repository: StandupSummaryRepository,
    private readonly messages: MessagesRepository,
    private readonly access: AccessService,
    private readonly citations: AiCitationAccess,
    private readonly settings: SettingsService,
    private readonly limiter: RateLimiter,
    private readonly gate: ProviderGate,
    private readonly budget: AiTokenBudget,
    private readonly realtime: RealtimePublisher,
    @InjectQueue(QUEUES.standupSummarize) private readonly queue: Queue<StandupSummaryJob>,
  ) {}

  async getSummary(
    slug: string,
    key: string,
    localDate: string,
    userId: string,
  ): Promise<StandupSummary> {
    const { scope } = await this.standups.requireReadableProject(slug, key, userId);
    return this.view(userId, scope, await this.requireRun(scope, localDate));
  }

  /** Starts a summary of the day, or joins the one that is being made; either way the view of it. */
  async generate(
    slug: string,
    key: string,
    localDate: string,
    userId: string,
  ): Promise<StandupSummary> {
    const { user, scope } = await this.standups.requireReadableProject(slug, key, userId);
    const run = await this.requireRun(scope, localDate);
    const channelId = run.threadRoot?.channelId;
    if (channelId === undefined || !(await this.access.can(user, 'channel.read', { channelId }))) {
      throw refused('hidden');
    }
    if (run.threadRoot?.channel.archivedAt !== null) throw refused('archived');
    if (!(await maySummarize(this.access, userId, { ...scope, channelId }))) {
      throw refused('forbidden');
    }

    // Before the switch and every limit: a second press asks for nothing new.
    let runToken = await this.activeToken(run.id);
    if (runToken === null) {
      runToken = randomUUID();
      const active = await this.start(runToken, userId, { ...scope, channelId }, run.id);
      if (active === null) {
        // Before the job is added, so that nobody hears of its end first.
        await this.realtime.publishToPeople({ channelId }, STANDUP_SUMMARY_EVENT, {
          projectId: scope.projectId,
          localDate: run.localDate,
          status: 'PENDING',
        });
      } else {
        runToken = active;
      }
    }
    // Also for a start that is not new: its job may never have reached Redis. Adding the same one
    // again is a no-op.
    await this.enqueue({ runId: run.id, runToken });
    return this.view(userId, scope, run);
  }

  /** Stores the start and returns null, or returns the token of one that came first. */
  private async start(
    runToken: string,
    userId: string,
    place: Scope & { channelId: string },
    runId: string,
  ): Promise<string | null> {
    if (!aiOffered(this.settings)) throw apiError(503, 'ai.disabled');
    if ((await this.repository.answerVersions(runId)).size === 0) throw refused('no_answers');
    const turn = await this.takeTurn(runId);
    try {
      return turn.active ?? (await this.startCounted(runToken, userId, place, runId));
    } finally {
      if (turn.receipt) await this.limiter.release(turn.receipt);
    }
  }

  /**
   * One press of a day at a time (UL-1114), so that the second of two at once finds the row of the
   * first and is not refused by a limit the first one has just filled. In Redis, as the limits are:
   * asking them under the lock of the channel row would hold up every message of the channel.
   */
  private async takeTurn(
    runId: string,
  ): Promise<{ active: string | null; receipt: AttemptReceipt | null }> {
    const until = Date.now() + TURN_WAIT_MS;
    for (;;) {
      const turn = await this.limiter.consumeAttempt([
        { scope: 'standup:summary:start', subject: runId, limit: 1, windowMs: TURN_WINDOW_MS },
      ]);
      const receipt = turn.allowed ? turn.receipt : null;
      const active = await this.activeToken(runId);
      if (receipt !== null || active !== null || Date.now() >= until) return { active, receipt };
      await sleep(TURN_RETRY_MS);
    }
  }

  /**
   * Counts the start in the limits of `POST /ai/requests`, in their order, and stores it. One that is
   * not stored under its token is uncounted at once: it joined another, or was refused.
   */
  private async startCounted(
    runToken: string,
    userId: string,
    { workspaceId, projectId, channelId }: Scope & { channelId: string },
    runId: string,
  ): Promise<string | null> {
    // First: what a lost start of this day still holds may be the room this one needs.
    await settleOverdueStarts(this.repository, this.budget, runId);
    const id = summaryBudgetId(runToken);
    const chat = chatGateOf(workspaceId, await this.repository.findOwnProvider(workspaceId));
    const refusal =
      (await spentDayRefusal(
        this.gate,
        chat,
        AI_KIND_PRIORITY.STANDUP,
        STANDUP_SUMMARY_LAST_START_MS,
      )) ??
      (await dailyRefusal(
        this.budget,
        this.settings,
        { id, userId, workspaceId, kind: 'STANDUP' },
        chat,
      ));
    if (refusal) return this.joinOrThrow(refusal, runId);

    let counted: AttemptReceipt | null = null;
    let mayBeStored = false;
    try {
      const asked = await takeAiRequestPlace(this.limiter, this.settings, userId);
      if (!asked.allowed) {
        return await this.joinOrThrow(rateLimitedException(asked.retryAfterMs), runId);
      }
      counted = asked.receipt;
      mayBeStored = true;
      const at = new Date();
      const result = await this.repository.start(
        { runId, runToken, userId, at, aliveSince: aliveSince(at) },
        (tx) => this.messages.readSendFacts(tx, channelId, userId),
        (facts) => this.judge(facts, projectId),
      );
      if (result.status === 'started') return null;
      mayBeStored = false;
      if (result.status === 'pending') return result.runToken;
      throw refused(result.status);
    } catch (error) {
      // The commit may have come through although its answer did not.
      if (mayBeStored) mayBeStored = await this.isStored(runId, runToken);
      throw error;
    } finally {
      if (!mayBeStored) {
        await this.budget.release(id);
        if (counted) await this.limiter.release(counted);
      }
    }
  }

  /** A press without its turn may be refused because of the start it came with. */
  private async joinOrThrow(refusal: HttpException, runId: string): Promise<string> {
    const active = await this.activeToken(runId);
    if (active === null) throw refusal;
    return active;
  }

  /** Also true when nobody can say: a reservation too many ends with its day. */
  private async isStored(runId: string, runToken: string): Promise<boolean> {
    return this.repository.find(runId).then(
      (row) => row?.runToken === runToken,
      () => true,
    );
  }

  /** The checks of `generate` again, on the facts read under the row locks. */
  private judge(facts: MessageSendFacts, projectId: string): StartRefusal | null {
    if (facts.channel.projectId !== projectId || !this.access.canReadChannelFacts(facts)) {
      return 'hidden';
    }
    if (facts.channel.archivedAt !== null) return 'archived';
    return facts.projectRole !== null && this.access.canSendMessageFacts(facts)
      ? null
      : 'forbidden';
  }

  private async requireRun({ projectId }: Scope, localDate: string): Promise<StandupRunRow> {
    const run = await this.runs.findRun(projectId, localDate);
    if (!run) throw apiError(404, 'standup.run_not_found');
    return run;
  }

  private async activeToken(runId: string): Promise<string | null> {
    const row = await this.repository.find(runId);
    return row && isActive(row) ? row.runToken : null;
  }

  private async enqueue(job: StandupSummaryJob): Promise<void> {
    try {
      await this.queue.add(STANDUP_SUMMARY_JOB, job, standupSummaryJobOptions(job.runToken));
    } catch (error) {
      // The row stays PENDING: the next press adds the job again.
      this.logger.error(
        `Standup summary of ${job.runId} was stored but not queued: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw apiError(503, 'service.unavailable', { message: 'AI queue is unavailable' });
    }
  }

  /**
   * The one way a summary leaves the api. Its text is a copy of the answers, so it goes with the
   * right to read their channel now, and with every answer it was written from: one that is changed
   * or gone hides the whole summary, should a transaction ever miss `removeFromStandupSummaries`.
   *
   * The right to read is asked first, so that the time of the answer tells nothing, and again last,
   * after everything that is shown.
   */
  private async view(userId: string, scope: Scope, run: StandupRunRow): Promise<StandupSummary> {
    const channelId = run.threadRoot?.channelId;
    if (channelId === undefined) return NONE;
    const mayRead = () => this.access.can({ id: userId }, 'channel.read', { channelId });
    if (!(await mayRead())) return NONE;
    const row = await this.repository.find(run.id);
    const citationsFor = await this.citations.load(citedIn(row));
    const versions = await this.repository.answerVersions(run.id);
    const canGenerate = await maySummarize(this.access, userId, { ...scope, channelId });
    if (!(await mayRead())) return NONE;

    const active = row !== null && isActive(row);
    const day: StandupSummary = {
      ...NONE,
      canGenerate: canGenerate && !active && versions.size > 0 && aiOffered(this.settings),
    };
    if (row === null) return day;
    const used = row.sources.filter(({ n }) => n !== null);
    const shown = row.sections !== null && areUnchanged(used, versions);
    if (row.status === 'READY' && !shown) return day;
    // A start whose job was lost, or whose worker died, does not say "being prepared" for ever.
    const failed = row.status === 'ERROR' || (row.status === 'PENDING' && !active);
    return StandupSummarySchema.parse({
      ...day,
      status: failed ? 'ERROR' : row.status,
      error: failed ? errorCodeOf(row) : null,
      ...(shown && {
        sections: row.sections,
        citations: citationsFor({ channelIds: new Set([channelId]), projectIds: new Set() }),
        coverage: { answers: row.sources.length, covered: used.length },
        stale: row.sources.length !== versions.size || !areUnchanged(row.sources, versions),
        generatedAt: row.generatedAt?.toISOString() ?? null,
      }),
    });
  }
}

const aliveSince = (now: Date) => new Date(now.getTime() - STANDUP_SUMMARY_MAX_WAIT_MS);

/** Whether the summary is being made: younger than the longest time one may take. */
function isActive({ status, requestedAt }: StandupSummaryRow): boolean {
  return status === 'PENDING' && requestedAt > aliveSince(new Date());
}

function errorCodeOf({ errorCode }: StandupSummaryRow) {
  return AI_REQUEST_ERROR_CODES.find((code) => code === errorCode) ?? 'ai.generation_failed';
}

/** The answers the points name, and no others, by number. */
function citedIn(row: StandupSummaryRow | null): AiCitation[] {
  if (row?.sections == null) return [];
  const { progress, blockers, helpNeeded } = row.sections;
  const cited = new Set(
    [...progress, ...blockers, ...helpNeeded].flatMap(({ sources }) => sources),
  );
  return row.sources.flatMap(({ n, messageId }) =>
    n !== null && cited.has(n)
      ? [storedCitation(n, { type: 'STANDUP_ANSWER', id: messageId })]
      : [],
  );
}

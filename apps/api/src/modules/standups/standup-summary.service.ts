import { randomUUID } from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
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
import { RateLimiter } from '../../core/rate-limit/rate-limiter.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import { AiCitationAccess } from '../ai/ai-citation-access.js';
import { enforceAiRequestLimit } from '../ai/ai-request-limits.js';
import { storedCitation } from '../ai/sources/ai-citations.js';
import { MessagesRepository } from '../messages/messages.repository.js';
import { maySummarize } from './standup-summary-access.js';
import {
  STANDUP_SUMMARY_JOB,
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

    // Before the switch and the limit: a second press asks for nothing new.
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
    if (!this.settings.get('ai.enabled')) throw apiError(503, 'ai.disabled');
    if ((await this.repository.answerVersions(runId)).size === 0) throw refused('no_answers');
    await enforceAiRequestLimit(this.limiter, this.settings, userId);
    const at = new Date();
    const result = await this.repository.start(
      { runId, runToken, userId, at, aliveSince: aliveSince(at) },
      (tx) => this.messages.readSendFacts(tx, place.channelId, userId),
      (facts) => this.judge(facts, place.projectId),
    );
    if (result.status === 'started') return null;
    if (result.status === 'pending') return result.runToken;
    throw refused(result.status);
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
      canGenerate: canGenerate && !active && versions.size > 0 && this.settings.get('ai.enabled'),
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

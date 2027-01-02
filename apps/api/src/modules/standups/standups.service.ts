import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import {
  fieldConflictIssue,
  type ListStandupRunsQuery,
  type ListStandupRunsResponse,
  ListStandupRunsResponseSchema,
  type StandupParticipation,
  StandupQuestionSchema,
  type StandupRunDetail,
  StandupRunDetailSchema,
  type StandupSettingsResponse,
  StandupSettingsResponseSchema,
  StandupVersionConflictResponseSchema,
  type UpdateStandupConfigRequest,
  type ValidationErrorResponse,
} from '@app/contracts';
import { AccessService, type ChannelAccess } from '../../core/access/access.service.js';
import { apiError, errorBody } from '../../core/errors/api-error.js';
import { StandupAnswersRepository, toStandupAnswer } from './standup-answers.repository.js';
import { StandupSchedulerService } from './standup-scheduler.service.js';
import {
  StandupsRepository,
  type StandupConfigRow,
  type StandupRunRow,
} from './standups.repository.js';

function toConfig(row: StandupConfigRow, channelId: string | null) {
  return {
    channelId,
    questions: StandupQuestionSchema.array().parse(row.questions),
    localTime: row.localTime,
    days: row.days,
    tz: row.tz,
    enabled: row.enabled,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function invalidFields(issues: ValidationErrorResponse['issues']): BadRequestException {
  const body: ValidationErrorResponse = {
    statusCode: 400,
    code: 'validation.failed',
    message: 'Validation failed',
    issues,
  };
  return new BadRequestException(body);
}

/** Standup settings of a project (UL-370): who may read and change them, and what is stored. */
@Injectable()
export class StandupsService {
  private readonly logger = new Logger(StandupsService.name);

  constructor(
    private readonly repository: StandupsRepository,
    private readonly access: AccessService,
    private readonly scheduler: StandupSchedulerService,
    private readonly answers: StandupAnswersRepository,
  ) {}

  /** The project of the route, or 404 — an invisible project is "not found" (ADR-0002 §0). */
  async requireReadableProject(slug: string, key: string, userId: string) {
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    const project = workspace && (await this.repository.findProjectByKey(workspace.id, key));
    const user = { id: userId };
    const scope = workspace && project && { workspaceId: workspace.id, projectId: project.id };
    if (!scope || !(await this.access.can(user, 'project.read', scope))) {
      throw apiError(404, 'project.not_found');
    }
    return { user, scope };
  }

  async getSettings(slug: string, key: string, userId: string): Promise<StandupSettingsResponse> {
    const { user, scope } = await this.requireReadableProject(slug, key, userId);
    const [config, canManage] = await Promise.all([
      this.repository.findConfig(scope.projectId),
      this.access.can(user, 'project.standup.manage', scope),
    ]);
    return this.toSettings(user, scope.projectId, config, canManage);
  }

  async updateSettings(
    slug: string,
    key: string,
    input: UpdateStandupConfigRequest,
    userId: string,
  ): Promise<StandupSettingsResponse> {
    const { user, scope } = await this.requireReadableProject(slug, key, userId);
    if (!(await this.access.can(user, 'project.standup.manage', scope))) {
      throw apiError(403, 'standup.manage_forbidden');
    }
    const result = await this.repository.saveConfig(
      scope.workspaceId,
      scope.projectId,
      userId,
      input,
      (workspaceRole, projectRole) => this.access.canManageStandup(workspaceRole, projectRole),
    );
    switch (result.status) {
      case 'not_found':
        throw apiError(404, 'project.not_found');
      case 'forbidden':
        throw apiError(403, 'standup.manage_forbidden');
      case 'channel_invalid':
        throw invalidFields([fieldConflictIssue('channelId', 'standup.channel_invalid')]);
      case 'incomplete':
        throw invalidFields(
          result.missing.map((field) => fieldConflictIssue(field, 'validation.required')),
        );
      case 'conflict':
        throw new ConflictException(
          StandupVersionConflictResponseSchema.parse({
            ...errorBody(409, 'standup.version_conflict'),
            settings: await this.toSettings(user, scope.projectId, result.config, true),
          }),
        );
      case 'saved':
        await this.syncScheduler(result.config);
        return this.toSettings(user, scope.projectId, result.config, true);
    }
  }

  /**
   * The project's standup days, newest first, one page at a time (UL-375). Any project member
   * reads the history (TZ-STANDUP-07); what the days' threads hold stays behind the channel's
   * own read check (see `toRuns`).
   */
  async listRuns(
    slug: string,
    key: string,
    query: ListStandupRunsQuery,
    userId: string,
  ): Promise<ListStandupRunsResponse> {
    const { user, scope } = await this.requireReadableProject(slug, key, userId);
    const rows = await this.repository.listRuns(scope.projectId, query.before, query.limit + 1);
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return ListStandupRunsResponseSchema.parse({
      runs: await this.toRuns(user, page),
      nextBefore: rows.length > query.limit && last ? last.localDate : null,
    });
  }

  /** One standup day of the project, or 404 `standup.run_not_found`. */
  async getRun(
    slug: string,
    key: string,
    localDate: string,
    userId: string,
  ): Promise<StandupRunDetail> {
    const { user, scope } = await this.requireReadableProject(slug, key, userId);
    const row = await this.repository.findRun(scope.projectId, localDate);
    if (!row) throw apiError(404, 'standup.run_not_found');
    const [run] = await this.toRuns(user, [row]);
    // `threadRootId` is null for a channel the caller cannot read: nothing of it leaves then.
    const readable = run?.threadRootId != null;
    const [answer, mayAnswer, participation] = readable
      ? await Promise.all([
          this.answers.findAnswer(row.id, userId),
          this.access.can(user, 'project.standup.answer', scope),
          this.participation(row.id, scope),
        ])
      : [null, false, null];
    return StandupRunDetailSchema.parse({
      ...run,
      myAnswer: answer && toStandupAnswer(answer),
      canAnswer: mayAnswer && row.threadRoot?.channel.archivedAt === null,
      participation,
    });
  }

  /**
   * "Answered N of M" (UL-374). M follows the project as it is now, not as it was when the day
   * opened; an answer stays counted after its author has left the project.
   */
  private async participation(
    runId: string,
    { workspaceId, projectId }: { workspaceId: string; projectId: string },
  ): Promise<StandupParticipation> {
    const [answered, expected] = await Promise.all([
      this.repository.listAnswered(runId),
      this.repository.listExpected(projectId, workspaceId),
    ]);
    const done = new Set(answered.map(({ id }) => id));
    return { answered, pending: expected.filter(({ id }) => !done.has(id)) };
  }

  /**
   * The standup channel is public when a day opens (UL-371), but it may turn private later, and a
   * project member outside it must not learn its message ids or how busy it is (ADR-0002 §0).
   * So `channelId`, `threadRootId` and `answerCount` are filled only for a channel the caller may
   * read; each distinct channel of the page is checked once.
   */
  private async toRuns(user: { id: string }, rows: readonly StandupRunRow[]) {
    const readable = new Map<string, boolean>();
    for (const row of rows) {
      const channelId = row.threadRoot?.channelId;
      if (channelId !== undefined && !readable.has(channelId)) {
        readable.set(channelId, await this.access.can(user, 'channel.read', { channelId }));
      }
    }
    const visible = (row: StandupRunRow) =>
      row.threadRoot !== null && readable.get(row.threadRoot.channelId) === true;
    const counts = await this.repository.countReplies(
      rows.flatMap((row) => (visible(row) && row.threadRootId !== null ? [row.threadRootId] : [])),
    );
    return rows.map((row) => {
      const shown = visible(row) ? row : null;
      return {
        id: row.id,
        localDate: row.localDate,
        questions: StandupQuestionSchema.array().parse(row.questions),
        channelId: shown?.threadRoot?.channelId ?? null,
        threadRootId: shown?.threadRootId ?? null,
        answerCount: shown?.threadRootId ? (counts.get(shown.threadRootId) ?? 0) : null,
        createdAt: row.createdAt.toISOString(),
      };
    });
  }

  /**
   * After the commit: the database is the source of truth, so a Redis failure does not undo or
   * fail the save. The worker's periodic reconcile (StandupSchedulerReconciler) or the next save
   * repairs the scheduler (UL-371).
   */
  private async syncScheduler(config: StandupConfigRow): Promise<void> {
    try {
      await this.scheduler.sync(config.id);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(`Standup scheduler of config ${config.id} not updated: ${reason}`);
    }
  }

  /**
   * The settings as this caller may see them, for the read and for the answer of a save. The
   * configured channel is public when it is saved, but may be closed later: to a caller who may not
   * know it, it is `channelId: null` and absent from `channels` (UL-856).
   */
  private async toSettings(
    user: { id: string },
    projectId: string,
    config: StandupConfigRow | null,
    canManage: boolean,
  ): Promise<StandupSettingsResponse> {
    const configuredId = config?.channelId ?? null;
    const rows = await this.repository.listChannels(projectId, configuredId);
    const configured = rows.find(({ id }) => id === configuredId);
    const known =
      configured !== undefined && (await this.mayKnowChannel(user, projectId, configured));
    return StandupSettingsResponseSchema.parse({
      config: config && toConfig(config, known ? configured.id : null),
      channels: rows
        .filter((channel) => channel !== configured || known)
        .map(({ id, name, archivedAt }) => ({
          id,
          name: name ?? '',
          archivedAt: archivedAt?.toISOString() ?? null,
        })),
      canManage,
    });
  }

  /**
   * Whoever reads the settings gets the names of the project's PUBLIC channels, a workspace admin
   * outside the project too (ADR-0002 §3), so the configured one is no secret then, archived or
   * not. Any other channel takes `channel.read`, which also keeps it from an impersonation session
   * (ADR-0007 §7.4).
   */
  private async mayKnowChannel(
    user: { id: string },
    projectId: string,
    channel: ChannelAccess,
  ): Promise<boolean> {
    if (channel.type === 'PUBLIC' && channel.projectId === projectId) return true;
    return this.access.can(user, 'channel.read', { channel });
  }
}

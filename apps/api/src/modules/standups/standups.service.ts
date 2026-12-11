import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  fieldConflictIssue,
  StandupQuestionSchema,
  type StandupSettingsResponse,
  StandupSettingsResponseSchema,
  type UpdateStandupConfigRequest,
  type ValidationErrorResponse,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { StandupSchedulerService } from './standup-scheduler.service.js';
import { StandupsRepository, type StandupConfigRow } from './standups.repository.js';

function toConfig(row: StandupConfigRow) {
  return {
    channelId: row.channelId,
    questions: StandupQuestionSchema.array().parse(row.questions),
    localTime: row.localTime,
    days: row.days,
    tz: row.tz,
    enabled: row.enabled,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Standup settings of a project (UL-370): who may read and change them, and what is stored. */
@Injectable()
export class StandupsService {
  private readonly logger = new Logger(StandupsService.name);

  constructor(
    private readonly repository: StandupsRepository,
    private readonly access: AccessService,
    private readonly scheduler: StandupSchedulerService,
  ) {}

  /** The project of the route, or 404 — an invisible project is "not found" (ADR-0002 §0). */
  private async requireReadableProject(slug: string, key: string, userId: string) {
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
    return StandupSettingsResponseSchema.parse({
      config: config && toConfig(config),
      channels: await this.channels(scope.projectId, config?.channelId ?? null),
      canManage,
    });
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
      case 'channel_invalid': {
        const body: ValidationErrorResponse = {
          statusCode: 400,
          code: 'validation.failed',
          message: 'Validation failed',
          issues: [fieldConflictIssue('channelId', 'standup.channel_invalid')],
        };
        throw new BadRequestException(body);
      }
      case 'saved':
        await this.syncScheduler(result.config);
        return StandupSettingsResponseSchema.parse({
          config: toConfig(result.config),
          channels: await this.channels(scope.projectId, result.config.channelId),
          canManage: true,
        });
    }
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

  private async channels(projectId: string, configuredId: string | null) {
    const rows = await this.repository.listChannels(projectId, configuredId);
    return rows.map((channel) => ({
      id: channel.id,
      name: channel.name ?? '',
      archivedAt: channel.archivedAt?.toISOString() ?? null,
    }));
  }
}

import { Injectable } from '@nestjs/common';
import type {
  NotificationLevel,
  NotificationLevelResponse,
  ProjectKeyParams,
  SetNotificationLevelRequest,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { NotificationLevelWriteRepository } from './notification-level-write.repository.js';
import { NotificationLevelRepository } from './notification-level.repository.js';

/**
 * The caller's own notification level of a channel (UL-348) and of a project (UL-349). Only a
 * channel they can read and a project they can see: any other answers 404. A write checks
 * that twice, the second time under row locks.
 */
@Injectable()
export class NotificationLevelService {
  constructor(
    private readonly access: AccessService,
    private readonly repository: NotificationLevelRepository,
    private readonly writer: NotificationLevelWriteRepository,
  ) {}

  /** The level that applies in the channel, whoever set it. */
  async get(userId: string, channelId: string): Promise<NotificationLevelResponse> {
    await this.access.assertCanRead({ id: userId }, channelId);
    return this.repository.findWithSource(userId, channelId);
  }

  async set(
    userId: string,
    channelId: string,
    { level }: SetNotificationLevelRequest,
  ): Promise<NotificationLevelResponse> {
    await this.writeChannel(userId, channelId, level);
    return { level, source: 'CHANNEL' };
  }

  /** The channel follows its project again. */
  reset(userId: string, channelId: string): Promise<void> {
    return this.writeChannel(userId, channelId, null);
  }

  async getForProject(
    userId: string,
    project: ProjectKeyParams,
  ): Promise<NotificationLevelResponse> {
    const { projectId } = await this.requireProject(userId, project);
    return this.repository.findProjectLevel(userId, projectId);
  }

  async setForProject(
    userId: string,
    project: ProjectKeyParams,
    { level }: SetNotificationLevelRequest,
  ): Promise<NotificationLevelResponse> {
    await this.writeProject(userId, project, level);
    return { level, source: 'PROJECT' };
  }

  resetForProject(userId: string, project: ProjectKeyParams): Promise<void> {
    return this.writeProject(userId, project, null);
  }

  private async writeChannel(
    userId: string,
    channelId: string,
    level: NotificationLevel | null,
  ): Promise<void> {
    await this.access.assertCanRead({ id: userId }, channelId);
    const saved = await this.writer.saveChannel(userId, channelId, level, (facts) =>
      this.access.canReadChannelFacts(facts),
    );
    if (!saved) throw apiError(404, 'channel.not_found');
  }

  private async writeProject(
    userId: string,
    address: ProjectKeyParams,
    level: NotificationLevel | null,
  ): Promise<void> {
    const project = await this.requireProject(userId, address);
    const saved = await this.writer.saveProject(
      userId,
      project,
      level,
      (workspaceRole, projectRole) => this.access.canReadProjectFacts(workspaceRole, projectRole),
    );
    if (!saved) throw apiError(404, 'project.not_found');
  }

  /** The project's ids, or 404: an invisible project is "not found" (ADR-0002 §0). */
  private async requireProject(userId: string, { slug, key }: ProjectKeyParams) {
    const project = await this.repository.findProject(slug, key);
    if (!project || !(await this.access.can({ id: userId }, 'project.read', project))) {
      throw apiError(404, 'project.not_found');
    }
    return project;
  }
}

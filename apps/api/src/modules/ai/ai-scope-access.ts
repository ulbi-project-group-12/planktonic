import { Injectable } from '@nestjs/common';
import type { AiScope } from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import type { ChannelType } from '../../generated/prisma/client.js';
import type { AiReadScope } from './ai-handler.js';
import { AiRequestsRepository } from './ai-requests.repository.js';

/** A scope's ids, stored on the request for the worker's second check. */
export interface ResolvedAiScope {
  workspaceId: string;
  projectId: string | null;
  channelId: string | null;
  rootMessageId: string | null;
}

/** A scope as it is when it is asked for; the channel's type is for the rules of a kind, never stored. */
export interface AskedAiScope extends ResolvedAiScope {
  channelType: ChannelType | null;
}

/** What a user may read in one workspace at one moment. Never keep it: rights change. */
export interface AiReadable {
  channelIds: ReadonlySet<string>;
  projectIds: ReadonlySet<string>;
}

/**
 * Whether a user may have the assistant read a scope (UL-384, ADR-0002), asked twice: by the api
 * before the request is queued, and by the worker before the generation starts, because a job may
 * wait in the queue while the author loses access.
 *
 * A scope the user cannot see answers `404`, as the resource itself would. A project the user sees
 * but whose content they may not read (a workspace admin outside the project: the same rule as its
 * tasks and decisions) answers `403`.
 */
@Injectable()
export class AiScopeAccess {
  constructor(
    private readonly repository: AiRequestsRepository,
    private readonly access: AccessService,
  ) {}

  async resolve(userId: string, scope: AiScope): Promise<AskedAiScope> {
    const user = { id: userId };
    const workspace = await this.repository.findWorkspaceBySlug(scope.workspaceSlug);
    if (!workspace || (await this.access.getWorkspaceRole(user, workspace.id)) === null) {
      throw apiError(404, 'workspace.not_found');
    }
    const resolved: AskedAiScope = {
      workspaceId: workspace.id,
      projectId: null,
      channelId: null,
      rootMessageId: null,
      channelType: null,
    };
    switch (scope.type) {
      case 'WORKSPACE':
        return resolved;
      case 'PROJECT': {
        const project = await this.repository.findProjectByKey(workspace.id, scope.projectKey);
        const projectScope = project && { workspaceId: workspace.id, projectId: project.id };
        if (!projectScope || !(await this.access.can(user, 'project.read', projectScope))) {
          throw apiError(404, 'project.not_found');
        }
        if (!(await this.access.can(user, 'project.task.read', projectScope))) {
          throw apiError(403, 'access.forbidden');
        }
        return { ...resolved, projectId: projectScope.projectId };
      }
      case 'CHANNEL':
      case 'THREAD': {
        const channel = await this.access.assertCanRead(user, scope.channelId);
        if (channel.workspaceId !== workspace.id) throw apiError(404, 'channel.not_found');
        const withChannel = {
          ...resolved,
          projectId: channel.projectId,
          channelId: channel.id,
          channelType: channel.type,
        };
        if (scope.type === 'CHANNEL') return withChannel;
        if (!(await this.repository.isThreadRoot(channel.id, scope.rootMessageId))) {
          throw apiError(404, 'message.not_found');
        }
        return { ...withChannel, rootMessageId: scope.rootMessageId };
      }
    }
  }

  /** The worker's check on the stored ids: may the author still read all of it right now? */
  async canStillRead(userId: string, scope: ResolvedAiScope): Promise<boolean> {
    const user = { id: userId };
    if ((await this.access.getWorkspaceRole(user, scope.workspaceId)) === null) return false;
    if (scope.channelId !== null) {
      const readable = await this.access.can(user, 'channel.read', { channelId: scope.channelId });
      if (!readable) return false;
      return (
        scope.rootMessageId === null ||
        this.repository.isThreadRoot(scope.channelId, scope.rootMessageId)
      );
    }
    if (scope.projectId !== null) {
      return this.access.can(user, 'project.task.read', {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
      });
    }
    return true;
  }

  /**
   * Every channel and project of the workspace whose content the user may read right now. An id of
   * another workspace is never among them, even when its member reads the answer.
   */
  async listReadable(userId: string, workspaceId: string): Promise<AiReadable> {
    const user = { id: userId };
    const [channelIds, projectIds] = await Promise.all([
      this.access.listReadableChannelIds(user, workspaceId),
      this.access.listContentReadableProjectIds(user, workspaceId),
    ]);
    return { channelIds: new Set(channelIds), projectIds: new Set(projectIds) };
  }
}

/** Is every channel and project an answer was written from among the readable ones? */
export function canReadSources(
  { channelIds, projectIds }: AiReadScope,
  readable: AiReadable,
): boolean {
  return (
    channelIds.every((id) => readable.channelIds.has(id)) &&
    projectIds.every((id) => readable.projectIds.has(id))
  );
}

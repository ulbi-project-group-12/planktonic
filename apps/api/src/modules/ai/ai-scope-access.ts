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

/**
 * `gone`: the thread of the scope was deleted, and the author still read the channel after it was
 * found missing. Whoever lost access is `denied`, whether the thread is still there or not.
 */
export type AiScopeState = 'readable' | 'gone' | 'denied';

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

  /** May the author still read all of the stored scope right now, and is it all there? */
  async canStillRead(userId: string, scope: ResolvedAiScope): Promise<boolean> {
    return (await this.stateOf(userId, scope)) === 'readable';
  }

  /**
   * As {@link canStillRead}, for whoever tells the author why. Access is read before the thread, and
   * again when the thread is missing: it may have been lost, and the thread deleted, in between.
   */
  async stateOf(userId: string, scope: ResolvedAiScope): Promise<AiScopeState> {
    const user = { id: userId };
    const may = (allowed: boolean) => (allowed ? 'readable' : 'denied');
    if ((await this.access.getWorkspaceRole(user, scope.workspaceId)) === null) return 'denied';
    if (scope.channelId !== null) {
      const channel = { channelId: scope.channelId };
      if (!(await this.access.can(user, 'channel.read', channel))) return 'denied';
      if (scope.rootMessageId === null) return 'readable';
      if (await this.repository.isThreadRoot(scope.channelId, scope.rootMessageId)) {
        return 'readable';
      }
      const stillMember =
        (await this.access.getWorkspaceRole(user, scope.workspaceId)) !== null &&
        (await this.access.can(user, 'channel.read', channel));
      return stillMember ? 'gone' : 'denied';
    }
    if (scope.projectId !== null) {
      return may(
        await this.access.can(user, 'project.task.read', {
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
        }),
      );
    }
    return 'readable';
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

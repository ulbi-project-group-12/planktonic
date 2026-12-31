import { Injectable, Logger } from '@nestjs/common';
import {
  type AdminTransferWorkspaceRequest,
  type WorkspaceMember,
  WorkspaceMemberSchema,
} from '@app/contracts';
import { AuditService } from '../../core/audit/audit.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { WorkspaceOwnershipRepository } from '../workspace/workspace-ownership.repository.js';
import { WorkspaceOwnershipService } from '../workspace/workspace-ownership.service.js';
import { type AdminCaller, checkLockedCaller } from './admin-caller.js';
import { AdminUserActionsRepository } from './admin-user-actions.repository.js';

/**
 * A platform admin hands over a workspace whose owner is blocked (UL-1097): nobody in it could,
 * because only the owner transfers ownership. An owner who is not blocked keeps it.
 */
@Injectable()
export class AdminWorkspaceOwnershipService {
  private readonly logger = new Logger(AdminWorkspaceOwnershipService.name);

  constructor(
    private readonly actions: AdminUserActionsRepository,
    private readonly ownership: WorkspaceOwnershipRepository,
    private readonly announcer: WorkspaceOwnershipService,
    private readonly audit: AuditService,
  ) {}

  /** A repeat after a lost answer finds the member the owner already: nothing is written again. */
  async transfer(
    workspaceId: string,
    { userId, reason }: AdminTransferWorkspaceRequest,
    caller: AdminCaller,
  ): Promise<WorkspaceMember> {
    const targetId = userId.toLowerCase();
    const result = await this.actions.transaction(async (tx) => {
      await checkLockedCaller(this.actions, tx, 'platform.workspaces.manage', caller);
      const replaced = await this.ownership.replaceBlockedOwner(tx, workspaceId, targetId);
      if (replaced === 'workspace_not_found') throw apiError(404, 'admin.workspace_not_found');
      if (replaced === 'member_not_found') throw apiError(404, 'workspace.member_not_found');
      if (replaced === 'owner_active') throw apiError(409, 'admin.workspace_owner_active');
      if (replaced === 'conflict') throw apiError(409, 'workspace.member_changed');
      if (replaced.outcome === 'transferred') {
        await this.audit.record(tx, {
          actor: { kind: 'user', userId: caller.userId, sessionId: caller.sessionId },
          action: 'admin.workspace.ownership_transfer',
          target: { type: 'workspace', id: replaced.workspace.id },
          subjectUserId: targetId,
          reason,
          request: caller.request,
          before: { ownerId: replaced.formerOwnerId },
          after: { ownerId: targetId },
        });
      }
      return replaced;
    });

    if (result.outcome === 'transferred') {
      const { workspace, formerOwnerId, at } = result;
      this.announcer.announce(workspace.slug, [formerOwnerId, targetId], at);
      this.logger.log(
        `Workspace handed over id=${workspace.id} owner=${targetId} admin=${caller.userId}`,
      );
    }
    return WorkspaceMemberSchema.parse(result.owner);
  }
}

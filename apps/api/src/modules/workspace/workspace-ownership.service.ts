import { Injectable, Logger } from '@nestjs/common';
import {
  WORKSPACE_CHANGED_EVENT,
  type WorkspaceMember,
  WorkspaceMemberSchema,
  WorkspaceSlug,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { AuditService } from '../../core/audit/audit.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { withDeadlockRetry } from '../../core/prisma/deadlock.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { userRoom } from '../../core/realtime/rooms.js';
import { type ReauthCaller, ReauthService } from '../auth/reauth/reauth.service.js';
import { WorkspaceOwnershipRepository } from './workspace-ownership.repository.js';

/** The transfer of a workspace to another member (UL-877, ADR-0002 §2). */
@Injectable()
export class WorkspaceOwnershipService {
  private readonly logger = new Logger(WorkspaceOwnershipService.name);

  constructor(
    private readonly repository: WorkspaceOwnershipRepository,
    private readonly access: AccessService,
    private readonly reauth: ReauthService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimePublisher,
  ) {}

  /**
   * Makes the member the owner and the caller an admin. Needs a recent re-authentication of the
   * session (UL-484). A repeat after a lost answer finds the transfer done: the former owner, an
   * admin now, gets the same answer and nothing is written, recorded or announced again.
   */
  async transfer(
    slug: string,
    targetUserId: string,
    caller: ReauthCaller,
  ): Promise<WorkspaceMember> {
    const actor = { id: caller.userId };
    const targetId = targetUserId.toLowerCase();
    // The whole operation again when PostgreSQL picks it as a deadlock victim; the events go out
    // once, after it.
    const { workspace, result } = await withDeadlockRetry(async () => {
      const found = await this.repository.findWorkspace(slug);
      if (!found || !(await this.access.can(actor, 'workspace.read', { workspaceId: found.id }))) {
        throw apiError(404, 'workspace.not_found');
      }
      // Before the roles are read: a transfer to the caller may commit between the reads, and an
      // owner as their own target would pass for a repeat and be written without a re-authentication.
      if (targetId === actor.id) throw apiError(403, 'workspace.transfer_forbidden');
      const workspaceId = found.id;
      let targetRole = await this.access.getWorkspaceRole({ id: targetId }, workspaceId);
      if (!targetRole) throw apiError(404, 'workspace.member_not_found');

      // An owner is the target only of a repeat (or of a caller who has no right to transfer):
      // the repository tells them apart under the row locks and writes nothing.
      if (targetRole !== 'OWNER') {
        const allowed = await this.access.can(actor, 'workspace.ownership.transfer', {
          workspaceId,
          targetUserId: targetId,
        });
        if (allowed) {
          await this.reauth.requireRecent(caller.userId, caller.sessionId);
        } else {
          // The first of two equal requests may have committed since the target's role was read.
          // As the role of a repeat, OWNER lets the repository answer it, never transfer.
          targetRole = await this.access.getWorkspaceRole({ id: targetId }, workspaceId);
          if (targetRole !== 'OWNER') throw apiError(403, 'workspace.transfer_forbidden');
        }
      }

      const outcome = await this.repository.transfer(
        workspaceId,
        actor.id,
        targetId,
        targetRole,
        async (tx) => {
          await this.audit.record(tx, {
            actor: { kind: 'user', userId: actor.id, sessionId: caller.sessionId },
            action: 'workspace.ownership.transfer',
            target: { type: 'workspace', id: workspaceId },
            subjectUserId: targetId,
            before: { ownerId: actor.id },
            after: { ownerId: targetId },
            request: caller.request,
          });
        },
      );
      return { workspace: found, result: outcome };
    });
    if (result === 'forbidden') throw apiError(403, 'workspace.transfer_forbidden');
    if (result === 'member_not_found') throw apiError(404, 'workspace.member_not_found');
    if (result === 'conflict') throw apiError(409, 'workspace.member_changed');
    if (result.outcome === 'transferred') {
      this.announce(workspace.slug, [actor.id, targetId], result.at);
    }
    return WorkspaceMemberSchema.parse(result.owner);
  }

  /** Tells both people's open tabs to read their rights again; a failure costs only that hint. */
  private announce(workspaceSlug: string, userIds: readonly string[], at: Date): void {
    try {
      const event = {
        workspaceSlug: WorkspaceSlug.parse(workspaceSlug),
        kind: 'role' as const,
        at: at.toISOString(),
      };
      for (const userId of userIds) {
        this.realtime.publish(userRoom(userId), WORKSPACE_CHANGED_EVENT, event);
      }
    } catch (error) {
      this.logger.error(
        `Failed to announce the new owner of workspace:${workspaceSlug}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}

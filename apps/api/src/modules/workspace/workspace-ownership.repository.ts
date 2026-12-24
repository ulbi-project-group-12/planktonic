import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma, WsRole } from '../../generated/prisma/client.js';

export interface TransferredOwnership {
  outcome: 'transferred' | 'already_owner';
  owner: { userId: string; name: string; role: WsRole };
  /** The database clock, read under the row locks. */
  at: Date;
}

@Injectable()
export class WorkspaceOwnershipRepository {
  constructor(private readonly prisma: PrismaService) {}

  findWorkspace(slug: string) {
    return this.prisma.workspace.findUnique({
      where: { slug },
      select: { id: true, slug: true },
    });
  }

  /**
   * Makes `targetId` the owner and `ownerId` an admin, in one transaction. A workspace has exactly
   * one owner without an index for it: only the creation of a workspace and this method write
   * `OWNER`, and every transfer holds the row of the current owner `FOR UPDATE`, so the second of
   * two transfers waits and then finds that its caller is not the owner any more.
   *
   * Lock order, the same as adding a project member: users, then workspace_members, each in user
   * id order. A role change or a removal of either person waits for the commit and then no longer
   * finds the role it expects; a deactivation of the account waits on the user row.
   *
   * An admin who "transfers" to the current owner gets `already_owner` and nothing is written. That
   * is the former owner repeating after a lost answer, but any other admin gets the same: the roles
   * do not tell them apart, and the answer holds only what a member already sees.
   *
   * `targetRole` is the role the access check saw. `onTransferred` writes the audit record in the
   * same transaction.
   */
  transfer(
    workspaceId: string,
    ownerId: string,
    targetId: string,
    targetRole: WsRole,
    onTransferred: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<TransferredOwnership | 'forbidden' | 'member_not_found' | 'conflict'> {
    return this.prisma.$transaction(async (tx) => {
      const ids = Prisma.join([ownerId, targetId].map((id) => Prisma.sql`${id}::uuid`));
      const users = await tx.$queryRaw<{ id: string; name: string }[]>`
        SELECT id, name FROM users
        WHERE id IN (${ids}) AND deactivated_at IS NULL
        ORDER BY id
        FOR SHARE
      `;
      const members = await tx.$queryRaw<{ user_id: string; role: WsRole }[]>`
        SELECT user_id, role FROM workspace_members
        WHERE workspace_id = ${workspaceId}::uuid AND user_id IN (${ids})
        ORDER BY user_id
        FOR UPDATE
      `;
      const activeRole = (id: string) =>
        users.some((user) => user.id === id)
          ? members.find(({ user_id }) => user_id === id)?.role
          : undefined;
      const [clock] = await tx.$queryRaw<[{ at: Date }]>`SELECT clock_timestamp() AS at`;
      const target = users.find(({ id }) => id === targetId);
      const answer = (outcome: TransferredOwnership['outcome']) => ({
        outcome,
        owner: { userId: targetId, name: target?.name ?? '', role: WsRole.OWNER },
        at: clock.at,
      });

      const callerRole = activeRole(ownerId);
      const currentTargetRole = activeRole(targetId);
      if (callerRole === WsRole.ADMIN && currentTargetRole === WsRole.OWNER) {
        return answer('already_owner');
      }
      if (callerRole !== WsRole.OWNER) return 'forbidden';
      if (!currentTargetRole) return 'member_not_found';
      if (currentTargetRole !== targetRole) return 'conflict';

      const setRole = (userId: string, role: WsRole) =>
        tx.workspaceMember.update({
          where: { workspaceId_userId: { workspaceId, userId } },
          data: { role },
          select: { userId: true },
        });
      await setRole(ownerId, WsRole.ADMIN);
      await setRole(targetId, WsRole.OWNER);
      await onTransferred(tx);
      return answer('transferred');
    });
  }
}

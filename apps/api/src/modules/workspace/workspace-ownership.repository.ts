import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma, WsRole } from '../../generated/prisma/client.js';

export interface TransferredOwnership {
  outcome: 'transferred' | 'already_owner';
  owner: { userId: string; name: string; role: WsRole };
  /** The database clock, read under the row locks. */
  at: Date;
}

export interface ReplacedOwner extends TransferredOwnership {
  workspace: { id: string; slug: string };
  formerOwnerId: string;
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
   * one owner without an index for it: only the creation of a workspace and the two transfers here
   * write `OWNER`, and every transfer holds the row of the current owner `FOR UPDATE`, so the second of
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
      const { activeRole, answer } = await this.lockPair(tx, workspaceId, ownerId, targetId);

      const callerRole = activeRole(ownerId);
      const currentTargetRole = activeRole(targetId);
      if (callerRole === WsRole.ADMIN && currentTargetRole === WsRole.OWNER) {
        return answer('already_owner');
      }
      if (callerRole !== WsRole.OWNER) return 'forbidden';
      if (!currentTargetRole) return 'member_not_found';
      if (currentTargetRole !== targetRole) return 'conflict';

      await this.swapRoles(tx, workspaceId, ownerId, targetId);
      await onTransferred(tx);
      return answer('transferred');
    });
  }

  /**
   * Makes the active member `targetId` the owner in place of one whose account is blocked, in the
   * transaction of a platform admin's action (UL-1097); the former owner becomes an admin.
   *
   * The state of the owner's account is read under its row lock, which an unban needs too: either
   * the unban came first and the owner keeps the workspace (`owner_active`), or it waits and opens
   * the account of somebody who is not the owner any more. The rest is as in `transfer`: the lock
   * order, a removal or a ban of the target, and `already_owner` for a repeat, which writes nothing.
   * `conflict`: another transfer committed while this one waited.
   */
  async replaceBlockedOwner(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    targetId: string,
  ): Promise<
    ReplacedOwner | 'workspace_not_found' | 'member_not_found' | 'owner_active' | 'conflict'
  > {
    const workspace = await tx.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        id: true,
        slug: true,
        members: { where: { role: WsRole.OWNER }, select: { userId: true } },
      },
    });
    if (!workspace) return 'workspace_not_found';
    const { members, id, slug } = workspace;
    const [owner] = members;
    // Not one owner breaks the rule of `transfer`: nothing here may guess whom to replace.
    if (!owner || members.length > 1) return 'conflict';

    const formerOwnerId = owner.userId;
    const locked = await this.lockPair(tx, id, formerOwnerId, targetId);
    const replaced = (outcome: TransferredOwnership['outcome']) => ({
      ...locked.answer(outcome),
      workspace: { id, slug },
      formerOwnerId,
    });
    const targetRole = locked.activeRole(targetId);
    if (!targetRole) return 'member_not_found';
    if (targetRole === WsRole.OWNER) return replaced('already_owner');
    if (locked.role(formerOwnerId) !== WsRole.OWNER) return 'conflict';
    if (locked.activeRole(formerOwnerId)) return 'owner_active';

    await this.swapRoles(tx, id, formerOwnerId, targetId);
    return replaced('transferred');
  }

  /**
   * Locks both accounts, then both memberships, each in user id order, and reads them after the
   * waits. A blocked account is locked too, or an unban could commit behind the read.
   */
  private async lockPair(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    ownerId: string,
    targetId: string,
  ) {
    const ids = Prisma.join([ownerId, targetId].map((id) => Prisma.sql`${id}::uuid`));
    const users = await tx.$queryRaw<{ id: string; name: string; deactivated_at: Date | null }[]>`
      SELECT id, name, deactivated_at FROM users
      WHERE id IN (${ids})
      ORDER BY id
      FOR SHARE
    `;
    const members = await tx.$queryRaw<{ user_id: string; role: WsRole }[]>`
      SELECT user_id, role FROM workspace_members
      WHERE workspace_id = ${workspaceId}::uuid AND user_id IN (${ids})
      ORDER BY user_id
      FOR UPDATE
    `;
    const [clock] = await tx.$queryRaw<[{ at: Date }]>`SELECT clock_timestamp() AS at`;
    const role = (id: string) => members.find(({ user_id }) => user_id === id)?.role;
    const user = (id: string) => users.find((row) => row.id === id);
    return {
      role,
      activeRole: (id: string) => (user(id)?.deactivated_at === null ? role(id) : undefined),
      answer: (outcome: TransferredOwnership['outcome']): TransferredOwnership => ({
        outcome,
        owner: { userId: targetId, name: user(targetId)?.name ?? '', role: WsRole.OWNER },
        at: clock.at,
      }),
    };
  }

  private async swapRoles(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    formerOwnerId: string,
    ownerId: string,
  ): Promise<void> {
    const setRole = (userId: string, role: WsRole) =>
      tx.workspaceMember.update({
        where: { workspaceId_userId: { workspaceId, userId } },
        data: { role },
        select: { userId: true },
      });
    await setRole(formerOwnerId, WsRole.ADMIN);
    await setRole(ownerId, WsRole.OWNER);
  }
}

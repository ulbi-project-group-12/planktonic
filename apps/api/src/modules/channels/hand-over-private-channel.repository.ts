import type { Prisma } from '../../generated/prisma/client.js';

/**
 * ADR-0002 §6: a PRIVATE channel (active or archived) that has just lost its last admin with a
 * parent membership gives `ADMIN` to the active member who joined first — an active account
 * with workspace and project membership, by `channel_members.created_at`, then `user_id`. With
 * no such member an active channel is archived (its pending invitations go with it, §5) and an
 * archived one stays without an admin: nobody is left to read it. Call after deleting the departing user's
 * channel membership, within the same transaction and with the channel row locked.
 */
export async function handOverPrivateChannel(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  channel: { id: string; archived_at: Date | null },
) {
  const remaining = await tx.$queryRaw<{ user_id: string; role: string }[]>`
    SELECT cm.user_id, cm.role FROM channel_members cm
    JOIN channels c ON c.id = cm.channel_id
    JOIN users u ON u.id = cm.user_id AND u.deactivated_at IS NULL
    JOIN workspace_members wm ON wm.user_id = cm.user_id AND wm.workspace_id = ${workspaceId}::uuid
    JOIN project_members pm ON pm.user_id = cm.user_id AND pm.project_id = c.project_id
    WHERE cm.channel_id = ${channel.id}::uuid
    ORDER BY cm.created_at, cm.user_id
    FOR UPDATE OF cm
  `;
  if (remaining.some(({ role }) => role === 'ADMIN')) return;
  const [successor] = remaining;
  if (successor) {
    await tx.channelMember.update({
      where: { channelId_userId: { channelId: channel.id, userId: successor.user_id } },
      data: { role: 'ADMIN' },
    });
    return;
  }
  if (channel.archived_at === null) {
    // The database clock, like the archive of UL-180.
    await tx.$executeRaw`UPDATE channels SET archived_at = now() WHERE id = ${channel.id}::uuid`;
    await tx.channelInvite.deleteMany({ where: { channelId: channel.id } });
  }
}

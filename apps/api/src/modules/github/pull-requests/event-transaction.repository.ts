// What the transaction of every event about a pull request begins with (UL-322, UL-323).
import type { Prisma } from '../../../generated/prisma/client.js';

/** Both must match one `project_repos` row: that is what makes an event ours. */
export interface EventSource {
  deliveryId: string;
  repoId: bigint;
  installationId: bigint;
}

export interface Connection {
  id: string;
  projectId: string;
  /** Read through `RepoRulesSchema` only. */
  rules: unknown;
  createdAt: Date;
}

/**
 * The connection the event belongs to, locked until the transaction ends; undefined when there is
 * none. `FOR NO KEY UPDATE` in every event, so those of one repository go one after another.
 */
export async function lockConnection(
  tx: Prisma.TransactionClient,
  { repoId, installationId }: EventSource,
): Promise<Connection | undefined> {
  const lock = () =>
    tx.$queryRaw<Connection[]>`
      SELECT id, project_id AS "projectId", rules, created_at AS "createdAt" FROM project_repos
      WHERE repo_id = ${repoId} AND installation_id = ${installationId}
      FOR NO KEY UPDATE`;
  // Twice: the first may have waited for a disconnect, and only a new statement sees a connection
  // made meanwhile.
  return (await lock())[0] ?? (await lock())[0];
}

/** Marks the delivery as applied. `marked`: an earlier attempt had marked it already. */
export async function markApplied(
  tx: Prisma.TransactionClient,
  deliveryId: string,
): Promise<{ marked: boolean; receivedAt: Date }> {
  const where = { deliveryId };
  const { appliedAt, receivedAt } = await tx.githubDelivery.findUniqueOrThrow({
    where,
    select: { appliedAt: true, receivedAt: true },
  });
  await tx.githubDelivery.updateMany({ where, data: { appliedAt: new Date() } });
  return { marked: appliedAt !== null, receivedAt };
}

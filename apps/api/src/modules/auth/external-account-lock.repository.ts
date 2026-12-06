import type { PrismaService } from '../../core/prisma/prisma.service.js';

export type ExternalAccountTx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

/**
 * Serializes every mutation and dependent read of one user's links for one provider inside the
 * transaction. OAuth ticket completion takes this lock too: a session insert is then ordered
 * with unlink/replace by the same mechanism as those mutations themselves, instead of relying
 * on row-lock timing (which can also deadlock against the unlink's tombstone write).
 * Collisions in the int32 hash only cost extra serialization, never correctness.
 */
export async function lockExternalAccountUserProvider(
  tx: ExternalAccountTx,
  userId: string,
  provider: string,
): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtext(${userId}), hashtext(${provider}))`;
}

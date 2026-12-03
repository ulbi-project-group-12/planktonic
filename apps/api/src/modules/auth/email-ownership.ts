import type { PrismaService } from '../../core/prisma/prisma.service.js';

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

/**
 * A password hash that never matches: login accepts only Argon2id hashes. The registration
 * migration used the same sentinel for accounts created before passwords existed.
 */
export const UNUSABLE_PASSWORD_HASH = '!';

/**
 * The first proof that the mailbox is really its owner's. Passwords and sessions created before
 * that moment may belong to whoever registered the address, not to the owner (pre-hijacking), so
 * they die in the same transaction that proves ownership. A later proof changes nothing: access
 * created after the first one is the owner's own.
 * Returns true when this call was the first proof. The caller must hold the user row's lock.
 */
export async function claimEmailOwnership(
  tx: Tx,
  userId: string,
  now = new Date(),
): Promise<boolean> {
  const firstProof = await tx.user.updateMany({
    where: { id: userId, emailVerifiedAt: null },
    data: { emailVerifiedAt: now, passwordHash: UNUSABLE_PASSWORD_HASH },
  });
  if (firstProof.count === 0) return false;
  await tx.session.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: now },
  });
  return true;
}

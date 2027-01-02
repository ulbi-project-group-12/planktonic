import type { PrismaService } from '../../core/prisma/prisma.service.js';

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

/**
 * A password hash that never matches: login accepts only Argon2id hashes. The registration
 * migration used the same sentinel for accounts created before passwords existed.
 */
export const UNUSABLE_PASSWORD_HASH = '!';

/**
 * The first passwordless email sign-in (UL-458) into an account whose address was never confirmed.
 * Whoever registered the address may not be its owner (pre-hijacking): the owner never confirmed
 * that registration, yet now proves the mailbox by signing in. The password and sessions created
 * before this moment may be the registrant's, so they die in the same transaction that verifies
 * the address; the caller creates the owner's own session after the sweep. Two-factor state
 * (UL-161: enabled or pending TOTP secret, recovery codes, login challenges) is the registrant's
 * too and goes with the password: otherwise the now passwordless account would keep a factor it
 * can never disable (that needs the password), and a pending setup could still be confirmed.
 * The consent given at registration (UL-759) goes too: it may be the registrant's, and nobody's
 * consent may stand for the owner's.
 * Once the address is verified this changes nothing: access created after that is the owner's
 * own, and email-link sign-in asks for its second factor when one is enabled (UL-483).
 * Returns true when this call was the first proof. The caller must hold the user row's lock.
 *
 * Confirming from the registration letter (UL-158) does NOT come here — see
 * {@link confirmRegisteredEmail}.
 */
export async function claimEmailOwnership(
  tx: Tx,
  userId: string,
  now = new Date(),
): Promise<boolean> {
  const firstProof = await tx.user.updateMany({
    where: { id: userId, emailVerifiedAt: null },
    data: {
      emailVerifiedAt: now,
      passwordHash: UNUSABLE_PASSWORD_HASH,
      totpSecretEncrypted: null,
      totpPendingAt: null,
      totpEnabledAt: null,
      totpLastStep: null,
      totpGeneration: { increment: 1 },
    },
  });
  if (firstProof.count === 0) return false;
  await tx.twoFactorBackupCode.deleteMany({ where: { userId } });
  await tx.twoFactorLoginChallenge.deleteMany({ where: { userId } });
  // A passkey of whoever pre-registered the address would outlive the password reset (UL-530).
  await tx.passkey.deleteMany({ where: { userId } });
  await tx.userConsent.deleteMany({ where: { userId } });
  await tx.session.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: now },
  });
  return true;
}

/**
 * Confirmation from the registration letter (UL-158, decision UL-468): only verifies the address.
 * That letter reaches only the mailbox owner and says to ignore it if they did not register, so
 * pressing Confirm affirms this very registration — its password and sessions are the owner's,
 * and nothing is swept. Returns true when this call verified the address. The caller must hold
 * the user row's lock.
 */
export async function confirmRegisteredEmail(
  tx: Tx,
  userId: string,
  now = new Date(),
): Promise<boolean> {
  const confirmed = await tx.user.updateMany({
    where: { id: userId, emailVerifiedAt: null },
    data: { emailVerifiedAt: now },
  });
  return confirmed.count > 0;
}

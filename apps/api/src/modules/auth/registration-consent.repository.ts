import type { Locale } from '@app/contracts';
import { type ConsentSource, Prisma } from '../../generated/prisma/client.js';

/**
 * The accepted versions as the sign-in flows carry them. Plain strings: the request schema has
 * checked them against the known versions, and during a deploy a replica of the older release must
 * not refuse a version that only the newer one knows.
 */
export interface AcceptedVersions {
  privacyPolicyVersion: string;
  termsVersion: string;
}

/**
 * Stores what the person accepted (UL-759). Call it only in the transaction that has just inserted
 * this user: an account that already existed never gets a consent from a sign-in.
 */
export async function insertRegistrationConsent(
  tx: Prisma.TransactionClient,
  userId: string,
  accepted: AcceptedVersions,
  source: ConsentSource,
  locale: Locale,
): Promise<void> {
  const row = { userId, source, locale };
  await tx.userConsent.createMany({
    data: [
      { ...row, kind: 'PRIVACY_POLICY', version: accepted.privacyPolicyVersion },
      { ...row, kind: 'TERMS', version: accepted.termsVersion },
    ],
  });
}

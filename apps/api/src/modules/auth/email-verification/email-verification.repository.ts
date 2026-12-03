import { Injectable } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { confirmRegisteredEmail } from '../email-ownership.js';

export interface NewEmailVerification {
  id: string;
  userId: string;
  tokenHash: string;
  requestIp: string | null;
  expiresAt: Date;
}

export type SpendOutcome =
  | { outcome: 'spent'; userId: string; verificationId: string }
  | { outcome: 'used' }
  | { outcome: 'invalid' };

interface VerificationRow {
  id: string;
  userId: string;
  usedAt: Date | null;
}

/** Expired tokens are kept this long (for support questions), then the next resend drops them. */
const KEEP_EXPIRED_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class EmailVerificationRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Stores a new token and supersedes the user's live one in one transaction. The user row is
   * locked first, so two concurrent resends of one user queue up instead of racing on the
   * one-live-token index.
   */
  async replaceLiveToken(verification: NewEmailVerification, now: Date): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${verification.userId}::uuid FOR UPDATE`;
      await tx.emailVerification.updateMany({
        where: { userId: verification.userId, usedAt: null, supersededAt: null },
        data: { supersededAt: now },
      });
      await tx.emailVerification.deleteMany({
        where: {
          userId: verification.userId,
          expiresAt: { lt: new Date(now.getTime() - KEEP_EXPIRED_MS) },
        },
      });
      await tx.emailVerification.create({ data: { ...verification, createdAt: now } });
    });
  }

  /**
   * Spends the token with this hash and confirms the address in one transaction. The user row is
   * locked before the conditional UPDATE, as every other writer of the table does: one lock
   * order, no deadlock when a resend and a use arrive together. Of two concurrent uses exactly
   * one wins the UPDATE. The other waited on the user-row lock, so its UPDATE matches nothing;
   * it reads the row once more (READ COMMITTED: a fresh snapshot) and answers `used` when the
   * winner spent it — a double click is the same "already confirmed" as a second visit.
   */
  async spend(tokenHash: string): Promise<SpendOutcome> {
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.emailVerification.findUnique({
        where: { tokenHash },
        select: { id: true, userId: true, usedAt: true },
      });
      if (!row) return { outcome: 'invalid' };
      if (row.usedAt) return { outcome: 'used' };

      await tx.$queryRaw`SELECT id FROM users WHERE id = ${row.userId}::uuid FOR UPDATE`;
      // Both racers may have read usedAt=null before one of them committed. PostgreSQL re-checks
      // the UPDATE's conditions after the lock wait, but the row saved above is still the old one:
      // read the flag again so the loser is a documented 409, not a misleading 410.
      const locked = await tx.emailVerification.findUnique({
        where: { id: row.id },
        select: { usedAt: true },
      });
      if (locked?.usedAt) return { outcome: 'used' };

      const [spent] = await tx.$queryRaw<Pick<VerificationRow, 'id'>[]>(
        Prisma.sql`UPDATE email_verifications SET used_at = clock_timestamp()
          WHERE id = ${row.id}::uuid AND used_at IS NULL AND superseded_at IS NULL
            AND expires_at > clock_timestamp() RETURNING id`,
      );
      if (!spent) {
        const current = await tx.emailVerification.findUnique({
          where: { id: row.id },
          select: { usedAt: true },
        });
        return current?.usedAt ? { outcome: 'used' } : { outcome: 'invalid' };
      }

      // Confirming the registration letter affirms this registration: the address is verified,
      // the password and sessions stay (UL-468). The sweep belongs to email-link sign-in only.
      await confirmRegisteredEmail(tx, row.userId);
      return { outcome: 'spent', userId: row.userId, verificationId: row.id };
    });
  }
}

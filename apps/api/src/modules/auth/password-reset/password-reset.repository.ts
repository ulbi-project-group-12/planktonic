import { Injectable } from '@nestjs/common';
import type { Locale } from '@app/contracts';
import { PrismaService } from '../../../core/prisma/prisma.service.js';

export interface ActivePasswordResetUser {
  id: string;
  email: string;
  locale: Locale | null;
}

export interface NewPasswordResetToken {
  id: string;
  userId: string;
  tokenHash: string;
  requestIp: string | null;
  requestUserAgent: string | null;
  expiresAt: Date;
}

export type PasswordResetConsumeOutcome =
  | {
      outcome: 'reset';
      userId: string;
      email: string;
      locale: Locale | null;
      tokenId: string;
      revokedSessionIds: string[];
    }
  | { outcome: 'invalid' };

/** Expired tokens are kept this long (for support questions), then the next request drops them. */
const KEEP_EXPIRED_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class PasswordResetRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The active account with this address (case-insensitive), with the address as stored and its
   * saved language, exactly as the email-link lookup (the letter's language, UL-451).
   */
  async findActiveUserByEmail(email: string): Promise<ActivePasswordResetUser | null> {
    const [user] = await this.prisma.$queryRaw<ActivePasswordResetUser[]>`
      SELECT id, email, locale FROM users
      WHERE lower(email) = lower(${email}) AND deactivated_at IS NULL`;
    return user ?? null;
  }

  /** Cheap existence precheck only; consume remains the atomic authority. */
  async hasToken(tokenHash: string): Promise<boolean> {
    const row = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      select: { id: true },
    });
    return row !== null;
  }

  /**
   * Stores a new token and supersedes the user's live one in one transaction. The user row is
   * locked first, so two concurrent requests for one user queue up instead of racing on the
   * one-live-token index. A deactivated or missing user answers false: the caller sends no letter.
   */
  async replaceLiveToken(token: NewPasswordResetToken, now: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<[{ id: string }?]>`
        SELECT id FROM users WHERE id = ${token.userId}::uuid AND deactivated_at IS NULL FOR UPDATE`;
      if (!locked) return false;
      await tx.passwordResetToken.updateMany({
        where: { userId: token.userId, usedAt: null, supersededAt: null },
        data: { supersededAt: now },
      });
      await tx.passwordResetToken.deleteMany({
        where: {
          userId: token.userId,
          expiresAt: { lt: new Date(now.getTime() - KEEP_EXPIRED_MS) },
        },
      });
      await tx.passwordResetToken.create({ data: { ...token, createdAt: now } });
      return true;
    });
  }

  /**
   * Spends the token with this hash and replaces the password in one transaction. The user row
   * is locked before the conditional UPDATE, as every other writer of the table does: one lock
   * order, no deadlock when a new request and a use arrive together. Of two concurrent uses
   * exactly one wins the UPDATE; the loser waited on the user-row lock, so its UPDATE matches
   * nothing. Every failure is the same `invalid`: unknown, expired, used, superseded and
   * deactivated are indistinguishable (UL-754).
   *
   * The reset proves the mailbox, so a never-verified address becomes verified; an already
   * verified one keeps its first timestamp. Two-factor state, backup codes, passkeys and
   * external accounts survive: they are the owner's own access, and the notice letter tells the
   * owner what changed. Every session dies — the attacker may hold one — and unfinished
   * two-factor login challenges go with them.
   */
  async consume(tokenHash: string, passwordHash: string): Promise<PasswordResetConsumeOutcome> {
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.passwordResetToken.findUnique({
        where: { tokenHash },
        select: {
          id: true,
          userId: true,
          usedAt: true,
          user: { select: { email: true, locale: true, deactivatedAt: true } },
        },
      });
      if (!row || row.usedAt || row.user.deactivatedAt) return { outcome: 'invalid' };

      const [locked] = await tx.$queryRaw<[{ id: string }?]>`
        SELECT id FROM users WHERE id = ${row.userId}::uuid AND deactivated_at IS NULL FOR UPDATE`;
      if (!locked) return { outcome: 'invalid' };

      // Both racers may have read usedAt=null before one of them committed; re-read under the lock.
      const current = await tx.passwordResetToken.findUnique({
        where: { id: row.id },
        select: { usedAt: true },
      });
      if (current?.usedAt) return { outcome: 'invalid' };

      // The expiry is compared with the database clock at the moment of the UPDATE
      // (clock_timestamp(), not the request's or the transaction's start), so a token that
      // expires while the request waits for a lock is refused.
      const [spent] = await tx.$queryRaw<[{ id: string }?]>`
        UPDATE password_reset_tokens SET used_at = clock_timestamp()
        WHERE id = ${row.id}::uuid AND used_at IS NULL AND superseded_at IS NULL
          AND expires_at > clock_timestamp() RETURNING id`;
      if (!spent) return { outcome: 'invalid' };

      await tx.$queryRaw`
        UPDATE users
        SET password_hash = ${passwordHash},
            email_verified_at = COALESCE(email_verified_at, clock_timestamp())
        WHERE id = ${row.userId}::uuid`;

      const now = new Date();
      const revoked = await tx.session.updateManyAndReturn({
        where: { userId: row.userId, revokedAt: null, expiresAt: { gt: now } },
        data: { revokedAt: now },
        select: { id: true },
      });
      await tx.twoFactorLoginChallenge.deleteMany({
        where: { userId: row.userId, consumedAt: null },
      });

      return {
        outcome: 'reset',
        userId: row.userId,
        email: row.user.email,
        // users_locale_check constrains the column, so the string Prisma reads is a Locale.
        locale: row.user.locale as Locale | null,
        tokenId: row.id,
        revokedSessionIds: revoked.map(({ id }) => id),
      };
    });
  }
}

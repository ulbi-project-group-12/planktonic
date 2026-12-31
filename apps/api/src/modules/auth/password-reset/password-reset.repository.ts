import { Injectable } from '@nestjs/common';
import { REVOKE_TIMEOUT_MS } from '../session/session.repository.js';
import type { Locale } from '@app/contracts';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { claimEmailOwnership } from '../email-ownership.js';
import {
  cancelLiveRecoveries,
  type RecordCancelledRecovery,
} from '../two-factor/two-factor-recovery.repository.js';
import { KEEP_EXPIRED_LINK_MS } from '../expired-links/expired-links.policy.js';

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

/** The ways into the account, besides the password, that are there after a reset (UL-918). */
export interface RemainingAccess {
  passkeys: number;
  linked: { provider: string; login: string }[];
}

export type PasswordResetConsumeOutcome =
  | {
      outcome: 'reset';
      userId: string;
      email: string;
      locale: Locale | null;
      tokenId: string;
      revokedSessionIds: string[];
      /** Started two-factor recoveries this reset cancelled; usually none. */
      cancelledRecoveryIds: string[];
      /** Whether two-factor authentication is on after the reset. */
      twoFactorEnabled: boolean;
      remaining: RemainingAccess;
    }
  | { outcome: 'invalid' };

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

  /**
   * Whether the token could be spent right now, without spending it: a dead one must answer 410
   * before the password policy can answer 400. A precheck only; consume stays the authority.
   */
  async isUsable(tokenHash: string): Promise<boolean> {
    const row = await this.prisma.passwordResetToken.findFirst({
      where: {
        tokenHash,
        usedAt: null,
        supersededAt: null,
        expiresAt: { gt: new Date() },
        user: { deactivatedAt: null },
      },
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
          expiresAt: { lt: new Date(now.getTime() - KEEP_EXPIRED_LINK_MS) },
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
   * Two-factor state, backup codes, passkeys and external accounts of a verified account survive:
   * they are the owner's own access, and the notice letter tells the owner what changed. A
   * never-verified address becomes verified, and as at the first email-link sign-in (UL-468) the
   * access that whoever registered it may have planted goes first: see claimEmailOwnership.
   * Every session dies — the attacker may hold one — and so does every sign-in already started:
   * unfinished two-factor login challenges and emailed sign-in links.
   *
   * A started two-factor recovery dies too (the lead's decision, 2026-12-20): someone who knew the
   * old password may have started it, and it would turn two-factor authentication off later.
   * `recordCancelled` writes the audit row of each in this transaction. `endCalls` ends every call
   * of the user (UL-1098).
   */
  async consume(
    tokenHash: string,
    passwordHash: string,
    recordCancelled: RecordCancelledRecovery,
    endCalls: (tx: Prisma.TransactionClient, userId: string) => Promise<void> | undefined,
  ): Promise<PasswordResetConsumeOutcome> {
    return this.prisma.$transaction(
      async (tx) => {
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

        const now = new Date();
        // Before the claim, which revokes sessions too but does not say which: their sockets must
        // be disconnected after the commit.
        const revoked = await tx.session.updateManyAndReturn({
          where: { userId: row.userId, revokedAt: null, expiresAt: { gt: now } },
          data: { revokedAt: now },
          select: { id: true },
        });
        await tx.twoFactorLoginChallenge.deleteMany({
          where: { userId: row.userId, consumedAt: null },
        });
        await tx.signInLink.updateMany({
          where: { userId: row.userId, usedAt: null, supersededAt: null },
          data: { supersededAt: now },
        });
        const cancelledRecoveryIds = await cancelLiveRecoveries(tx, row.userId, recordCancelled);
        // Does nothing for a verified address; it drops the old password, so the new one goes last.
        await claimEmailOwnership(tx, row.userId, now);
        const { totpEnabledAt } = await tx.user.update({
          where: { id: row.userId },
          data: { passwordHash },
          select: { totpEnabledAt: true },
        });
        // After the claim, which may have removed passkeys.
        const passkeys = await tx.passkey.count({ where: { userId: row.userId } });
        const linked = await tx.externalAccount.findMany({
          where: { userId: row.userId },
          select: { provider: true, providerLogin: true },
          orderBy: { provider: 'asc' },
        });
        const revokedSessionIds = revoked.map(({ id }) => id);
        // The last locks of the transaction (ADR-0010).
        await endCalls(tx, row.userId);

        return {
          outcome: 'reset',
          userId: row.userId,
          email: row.user.email,
          // users_locale_check constrains the column, so the string Prisma reads is a Locale.
          locale: row.user.locale as Locale | null,
          tokenId: row.id,
          revokedSessionIds,
          cancelledRecoveryIds,
          twoFactorEnabled: totpEnabledAt !== null,
          remaining: {
            passkeys,
            linked: linked.map(({ provider, providerLogin }) => ({
              provider,
              login: providerLogin,
            })),
          },
        };
      },
      { timeout: REVOKE_TIMEOUT_MS },
    );
  }
}

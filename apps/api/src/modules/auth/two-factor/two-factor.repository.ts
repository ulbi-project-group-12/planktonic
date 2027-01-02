import { createHash } from 'node:crypto';
import { REVOKE_TIMEOUT_MS } from '../session/session.repository.js';
import { Injectable } from '@nestjs/common';
import type {
  PlatformRole,
  TwoFactorLoginChallengeKind,
} from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import type { LoginChallengeInsert } from './login-challenge.js';
import { pendingSetupExpired, pendingSetupExpiredBefore } from './two-factor-setup-policy.js';

export interface TwoFactorUser {
  id: string;
  email: string;
  /** 'en' | 'ru' as a string (users_locale_check); null before the first sign-in after UL-451. */
  locale: string | null;
  passwordHash: string;
  totpSecretEncrypted: string | null;
  totpPendingAt: Date | null;
  totpEnabledAt: Date | null;
  totpLastStep: bigint | null;
  /** Identity of the setting: equal generation means the very setting verified (UL-482). */
  totpGeneration: number;
  deactivatedAt: Date | null;
  platformRole: PlatformRole | null;
}

export interface TwoFactorChallenge {
  id: string;
  userId: string;
  kind: TwoFactorLoginChallengeKind;
  passwordHash: string | null;
  nextPath: string | null;
  expiresAt: Date;
  consumedAt: Date | null;
  user: { email: string; deactivatedAt: Date | null };
}

interface LockedPendingSetting {
  totp_secret_encrypted: string | null;
  totp_pending_at: Date | null;
  totp_enabled_at: Date | null;
  totp_generation: number;
}

export type EnablePendingSetupResult =
  | { status: 'enabled'; revokedSessionIds: string[] }
  | { status: 'changed' }
  | { status: 'expired' };

const MAX_LIVE_LOGIN_CHALLENGES = 10;

export type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

/**
 * Writes a login challenge inside the caller's transaction while keeping at most ten live ones
 * per user. Spent and expired rows are deleted rather than kept as audit noise: password rows
 * duplicate the password hash of their login.
 *
 * The user row is locked first, before any challenge row: the order of every other writer here
 * (a password reset, disabling 2FA, its recovery). The insert needs a share lock on that row for
 * its foreign key anyway; taken last, it deadlocked with a reset deleting the same challenges.
 *
 * Under that lock a password challenge is written only while the hash it verified is still the
 * account's: false, and nothing written, when a reset replaced the password since (UL-811). The
 * other kinds carry no hash. None is written for an account closed meanwhile (UL-565).
 */
export async function insertLoginChallenge(
  tx: Tx,
  challenge: LoginChallengeInsert,
): Promise<boolean> {
  const [user] = await tx.$queryRaw<{ password_hash: string }[]>`
    SELECT password_hash FROM users
    WHERE id = ${challenge.userId}::uuid AND deactivated_at IS NULL FOR UPDATE`;
  if (!user) return false;
  if (challenge.passwordHash !== null && user.password_hash !== challenge.passwordHash) {
    return false;
  }
  const now = new Date();
  await tx.twoFactorLoginChallenge.deleteMany({
    where: {
      userId: challenge.userId,
      OR: [{ consumedAt: { not: null } }, { expiresAt: { lte: now } }],
    },
  });
  const live = await tx.twoFactorLoginChallenge.findMany({
    where: { userId: challenge.userId, consumedAt: null, expiresAt: { gt: now } },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  const excess = live.length + 1 - MAX_LIVE_LOGIN_CHALLENGES;
  if (excess > 0) {
    await tx.twoFactorLoginChallenge.deleteMany({
      where: { id: { in: live.slice(0, excess).map(({ id }) => id) } },
    });
  }
  await tx.twoFactorLoginChallenge.create({ data: challenge });
  return true;
}

/**
 * Locks the user row and reports whether 2FA is enabled at exactly `generation`. Setup, enable and
 * disable each bump it, so an equal generation means the very setting verified. Re-encryption under
 * a new key (UL-482) changes the ciphertext but not the generation, so it refuses nothing.
 */
async function lockEnabledSetting(tx: Tx, userId: string, generation: number): Promise<boolean> {
  const [user] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users
    WHERE id = ${userId}::uuid
      AND totp_enabled_at IS NOT NULL
      AND totp_generation = ${generation}
    FOR UPDATE`;
  return user !== undefined;
}

/**
 * Locks the user row (`FOR UPDATE`, the lock a platform-role grant takes) and reports whether the
 * account holds a platform role: then its 2FA must not be turned off (ADR-0007 §4).
 */
export async function refusePlatformAdmin(tx: Tx, userId: string): Promise<boolean> {
  const [user] = await tx.$queryRaw<{ platform_role: string | null }[]>`
    SELECT platform_role FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
  return user !== undefined && user.platform_role !== null;
}

@Injectable()
export class TwoFactorRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Runs `work` in one transaction: an audit record is only written inside one. */
  transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(work);
  }

  /** When the caller's live session began: the sign-in it proves (null when revoked or foreign). */
  async sessionStartedAt(userId: string, sessionId: string): Promise<Date | null> {
    const session = await this.prisma.session.findFirst({
      where: { id: sessionId, userId, revokedAt: null },
      select: { createdAt: true },
    });
    return session?.createdAt ?? null;
  }

  findUser(userId: string): Promise<TwoFactorUser | null> {
    return this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        locale: true,
        passwordHash: true,
        totpSecretEncrypted: true,
        totpPendingAt: true,
        totpEnabledAt: true,
        totpLastStep: true,
        totpGeneration: true,
        deactivatedAt: true,
        platformRole: true,
      },
    });
  }

  async status(userId: string): Promise<{ enabled: boolean; recoveryCodesRemaining: number }> {
    const [user, recoveryCodesRemaining] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId }, select: { totpEnabledAt: true } }),
      this.prisma.twoFactorBackupCode.count({ where: { userId, usedAt: null } }),
    ]);
    return {
      enabled: user?.totpEnabledAt !== null && user?.totpEnabledAt !== undefined,
      recoveryCodesRemaining,
    };
  }

  /** Browser and OS of one session, for the "which device" line of a notice letter. */
  findSessionDevice(
    sessionId: string,
  ): Promise<{ browser: string | null; os: string | null } | null> {
    return this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { browser: true, os: true },
    });
  }

  /**
   * Stores a new pending secret only while 2FA is still off: a setup confirmed concurrently after
   * the caller's check must not be silently turned back into a pending one. False when it is on.
   * The same write is the lazy sweeper of expired drafts (UL-487): there is no scheduler yet, and
   * every later setup retries this cleanup, so a failed or crashed sweep is recovered by the next one.
   */
  async savePendingSecret(userId: string, ciphertext: string): Promise<boolean> {
    const expiredBefore = pendingSetupExpiredBefore();
    return this.prisma.$transaction(async (tx) => {
      await tx.user.updateMany({
        where: {
          totpEnabledAt: null,
          totpSecretEncrypted: { not: null },
          OR: [{ totpPendingAt: null }, { totpPendingAt: { lte: expiredBefore } }],
        },
        data: { totpSecretEncrypted: null, totpPendingAt: null, totpLastStep: null },
      });
      const result = await tx.user.updateMany({
        where: { id: userId, totpEnabledAt: null },
        data: {
          totpSecretEncrypted: ciphertext,
          totpPendingAt: new Date(),
          totpLastStep: null,
          totpGeneration: { increment: 1 },
        },
      });
      return result.count === 1;
    });
  }

  /**
   * Clears exactly the expired pending setting the caller read. The generation, not the ciphertext,
   * is its identity: re-encryption changes the ciphertext without replacing the setting (UL-482).
   * It is not bumped here, so a confirmation already in flight still recognizes this setting and
   * is refused as expired rather than as an unknown setup. A fresh or already replaced draft does
   * not match, and an enabled setting is never cleared.
   */
  async clearExpiredPendingSecret(userId: string, generation: number): Promise<boolean> {
    const result = await this.prisma.user.updateMany({
      where: {
        id: userId,
        totpGeneration: generation,
        totpEnabledAt: null,
        totpSecretEncrypted: { not: null },
        OR: [{ totpPendingAt: null }, { totpPendingAt: { lte: pendingSetupExpiredBefore() } }],
      },
      data: { totpSecretEncrypted: null, totpPendingAt: null, totpLastStep: null },
    });
    return result.count === 1;
  }

  /**
   * Enables the exact pending setting the caller verified and replaces all recovery codes. The
   * generation and the TTL are checked again under the user-row lock: a restart, disable, cleanup
   * or enable that landed while the code was being verified cannot slip through, and a draft never
   * becomes enabled after fifteen minutes.
   */
  async enable(
    userId: string,
    generation: number,
    step: number,
    backupHashes: string[],
    keepSessionId: string,
    record: (tx: Tx, revokedSessionIds: string[]) => Promise<unknown> = () => Promise.resolve(),
  ): Promise<EnablePendingSetupResult> {
    return this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<LockedPendingSetting[]>`
        SELECT totp_secret_encrypted, totp_pending_at, totp_enabled_at, totp_generation
        FROM users
        WHERE id = ${userId}::uuid
        FOR UPDATE`;
        const locked = rows[0];
        if (!locked) return { status: 'changed' };
        if (locked.totp_enabled_at !== null || locked.totp_generation !== generation) {
          return { status: 'changed' };
        }

        const now = new Date();
        if (locked.totp_secret_encrypted === null) {
          // The generation still matches, so this is not a restarted setup: a lazy expiry cleanup
          // won the race while the caller was verifying the code. Report the real refusal reason.
          return {
            status: pendingSetupExpired(locked.totp_pending_at, now) ? 'expired' : 'changed',
          };
        }
        if (pendingSetupExpired(locked.totp_pending_at, now)) {
          await tx.user.updateMany({
            where: { id: userId, totpGeneration: generation, totpEnabledAt: null },
            data: { totpSecretEncrypted: null, totpPendingAt: null, totpLastStep: null },
          });
          return { status: 'expired' };
        }

        await tx.user.update({
          where: { id: userId },
          data: {
            totpEnabledAt: now,
            totpPendingAt: null,
            totpLastStep: BigInt(step),
            totpGeneration: { increment: 1 },
          },
        });
        await tx.twoFactorBackupCode.deleteMany({ where: { userId } });
        await tx.twoFactorBackupCode.createMany({
          data: backupHashes.map((codeHash) => ({ userId, codeHash })),
        });
        const ended = await tx.session.updateManyAndReturn({
          where: {
            userId,
            id: { not: keepSessionId },
            revokedAt: null,
            expiresAt: { gt: now },
          },
          data: { revokedAt: now },
          select: { id: true },
        });
        const revokedSessionIds = ended.map((session) => session.id);
        await record(tx, revokedSessionIds);
        return { status: 'enabled', revokedSessionIds };
      },
      { timeout: REVOKE_TIMEOUT_MS },
    );
  }

  /** Atomically remembers the accepted step; equal or older steps are replay and do not update. */
  async acceptTotpStep(userId: string, step: number): Promise<boolean> {
    const result = await this.prisma.user.updateMany({
      where: {
        id: userId,
        totpEnabledAt: { not: null },
        OR: [{ totpLastStep: null }, { totpLastStep: { lt: BigInt(step) } }],
      },
      data: { totpLastStep: BigInt(step) },
    });
    return result.count === 1;
  }

  /** Marks a backup code used in one conditional write, so parallel requests cannot reuse it. */
  async consumeBackupCode(userId: string, codeHashes: string[]): Promise<boolean> {
    const result = await this.prisma.twoFactorBackupCode.updateMany({
      where: { userId, codeHash: { in: codeHashes }, usedAt: null },
      data: { usedAt: new Date() },
    });
    return result.count === 1;
  }

  /**
   * Replaces the recovery codes only while the enabled setting is still the one whose factor the
   * caller verified (`verifiedGeneration`), read under the user-row lock. If 2FA was disabled and
   * set up again meanwhile, the new setting's codes stay. False, and nothing written, otherwise.
   */
  async replaceBackupCodes(
    userId: string,
    verifiedGeneration: number,
    backupHashes: string[],
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockEnabledSetting(tx, userId, verifiedGeneration))) return false;
      await tx.twoFactorBackupCode.deleteMany({ where: { userId } });
      await tx.twoFactorBackupCode.createMany({
        data: backupHashes.map((codeHash) => ({ userId, codeHash })),
      });
      return true;
    });
  }

  /**
   * Disables 2FA only while the enabled setting is still the one whose factor the caller verified,
   * read under the user-row lock: `changed`, and nothing written, when it changed meanwhile.
   *
   * `platform_admin` while the account holds a platform role (ADR-0007 §4): the role is read under
   * the same `FOR UPDATE` lock that a role grant takes (UL-543), so a concurrent grant and disable
   * cannot leave an admin without 2FA. Every path that turns 2FA off (this one, and the email
   * recovery of UL-486 when it lands) must go through {@link refusePlatformAdmin} in its own
   * transaction; resetting an admin's 2FA is CLI-only.
   */
  async disable(
    userId: string,
    verifiedGeneration: number,
  ): Promise<'disabled' | 'changed' | 'platform_admin'> {
    return this.prisma.$transaction(async (tx) => {
      if (await refusePlatformAdmin(tx, userId)) return 'platform_admin';
      if (!(await lockEnabledSetting(tx, userId, verifiedGeneration))) return 'changed';
      await tx.user.update({
        where: { id: userId },
        data: {
          totpSecretEncrypted: null,
          totpPendingAt: null,
          totpEnabledAt: null,
          totpLastStep: null,
          totpGeneration: { increment: 1 },
        },
      });
      await tx.twoFactorBackupCode.deleteMany({ where: { userId } });
      await tx.twoFactorLoginChallenge.deleteMany({ where: { userId, consumedAt: null } });
      return 'disabled';
    });
  }

  /** False when the account closed, or the password this sign-in verified is no longer its own. */
  createLoginChallenge(challenge: LoginChallengeInsert): Promise<boolean> {
    return this.prisma.$transaction((tx) => insertLoginChallenge(tx, challenge));
  }

  findLoginChallenge(ticket: string): Promise<TwoFactorChallenge | null> {
    return this.prisma.twoFactorLoginChallenge.findUnique({
      where: { tokenHash: createHash('sha256').update(ticket).digest('hex') },
      select: {
        id: true,
        userId: true,
        kind: true,
        passwordHash: true,
        nextPath: true,
        expiresAt: true,
        consumedAt: true,
        user: { select: { email: true, deactivatedAt: true } },
      },
    });
  }

  /**
   * Spends a password challenge. A passwordless one is spent together with its session instead
   * (SessionRepository.createIfTwoFactorUnchanged).
   */
  async consumeLoginChallenge(id: string): Promise<boolean> {
    const result = await this.prisma.twoFactorLoginChallenge.deleteMany({
      where: { id, consumedAt: null, expiresAt: { gt: new Date() } },
    });
    return result.count === 1;
  }
}

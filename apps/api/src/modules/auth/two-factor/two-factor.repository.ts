import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type {
  PlatformRole,
  TwoFactorLoginChallengeKind,
} from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import type { LoginChallengeInsert } from './login-challenge.js';

export interface TwoFactorUser {
  id: string;
  email: string;
  /** 'en' | 'ru' as a string (users_locale_check); null before the first sign-in after UL-451. */
  locale: string | null;
  passwordHash: string;
  totpSecretEncrypted: string | null;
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

const MAX_LIVE_LOGIN_CHALLENGES = 10;

export type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

/**
 * Writes a login challenge inside the caller's transaction while keeping at most ten live ones
 * per user. Spent and expired rows are deleted rather than kept as audit noise: password rows
 * duplicate the password hash of their login.
 */
export async function insertLoginChallenge(tx: Tx, challenge: LoginChallengeInsert): Promise<void> {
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
   */
  async savePendingSecret(userId: string, ciphertext: string): Promise<boolean> {
    const result = await this.prisma.user.updateMany({
      where: { id: userId, totpEnabledAt: null },
      data: {
        totpSecretEncrypted: ciphertext,
        totpLastStep: null,
        totpGeneration: { increment: 1 },
      },
    });
    return result.count === 1;
  }

  /** Enables the exact pending setting the caller verified and replaces all recovery codes. */
  async enable(
    userId: string,
    generation: number,
    step: number,
    backupHashes: string[],
    keepSessionId: string,
    record: (tx: Tx, revokedSessionIds: string[]) => Promise<unknown> = () => Promise.resolve(),
  ): Promise<string[] | null> {
    return this.prisma.$transaction(async (tx) => {
      const enabled = await tx.user.updateMany({
        where: { id: userId, totpGeneration: generation, totpEnabledAt: null },
        data: {
          totpEnabledAt: new Date(),
          totpLastStep: BigInt(step),
          totpGeneration: { increment: 1 },
        },
      });
      if (enabled.count !== 1) return null;
      await tx.twoFactorBackupCode.deleteMany({ where: { userId } });
      await tx.twoFactorBackupCode.createMany({
        data: backupHashes.map((codeHash) => ({ userId, codeHash })),
      });
      const ended = await tx.session.updateManyAndReturn({
        where: {
          userId,
          id: { not: keepSessionId },
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        data: { revokedAt: new Date() },
        select: { id: true },
      });
      const revokedSessionIds = ended.map((session) => session.id);
      await record(tx, revokedSessionIds);
      return revokedSessionIds;
    });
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

  createLoginChallenge(challenge: LoginChallengeInsert): Promise<void> {
    return this.prisma
      .$transaction(async (tx) => {
        await insertLoginChallenge(tx, challenge);
      })
      .then(() => undefined);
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

  async consumeLoginChallenge(id: string): Promise<boolean> {
    const result = await this.prisma.twoFactorLoginChallenge.deleteMany({
      where: { id, consumedAt: null, expiresAt: { gt: new Date() } },
    });
    return result.count === 1;
  }
}

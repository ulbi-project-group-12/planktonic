import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { TwoFactorLoginChallengeKind } from '../../../generated/prisma/client.js';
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
  deactivatedAt: Date | null;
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
 * Locks the user row and reports whether 2FA is enabled with exactly `ciphertext`. Every setup
 * seals a fresh secret with a random nonce, so equal ciphertext means the very setting verified.
 */
async function lockEnabledSetting(tx: Tx, userId: string, ciphertext: string): Promise<boolean> {
  const [user] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users
    WHERE id = ${userId}::uuid
      AND totp_enabled_at IS NOT NULL
      AND totp_secret_encrypted = ${ciphertext}
    FOR UPDATE`;
  return user !== undefined;
}

@Injectable()
export class TwoFactorRepository {
  constructor(private readonly prisma: PrismaService) {}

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
        deactivatedAt: true,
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
      data: { totpSecretEncrypted: ciphertext, totpLastStep: null },
    });
    return result.count === 1;
  }

  /** Enables the exact pending ciphertext the caller verified and replaces all recovery codes. */
  async enable(
    userId: string,
    ciphertext: string,
    step: number,
    backupHashes: string[],
    keepSessionId: string,
  ): Promise<string[] | null> {
    return this.prisma.$transaction(async (tx) => {
      const enabled = await tx.user.updateMany({
        where: { id: userId, totpSecretEncrypted: ciphertext, totpEnabledAt: null },
        data: { totpEnabledAt: new Date(), totpLastStep: BigInt(step) },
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
      return ended.map((session) => session.id);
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
  async consumeBackupCode(userId: string, codeHash: string): Promise<boolean> {
    const result = await this.prisma.twoFactorBackupCode.updateMany({
      where: { userId, codeHash, usedAt: null },
      data: { usedAt: new Date() },
    });
    return result.count === 1;
  }

  /**
   * Replaces the recovery codes only while the enabled setting is still the one whose factor the
   * caller verified (`verifiedCiphertext`), read under the user-row lock. If 2FA was disabled and
   * set up again meanwhile, the new setting's codes stay. False, and nothing written, otherwise.
   */
  async replaceBackupCodes(
    userId: string,
    verifiedCiphertext: string,
    backupHashes: string[],
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockEnabledSetting(tx, userId, verifiedCiphertext))) return false;
      await tx.twoFactorBackupCode.deleteMany({ where: { userId } });
      await tx.twoFactorBackupCode.createMany({
        data: backupHashes.map((codeHash) => ({ userId, codeHash })),
      });
      return true;
    });
  }

  /**
   * Disables 2FA only while the enabled setting is still the one whose factor the caller verified,
   * read under the user-row lock. False, and nothing written, when the setting changed meanwhile.
   */
  async disable(userId: string, verifiedCiphertext: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockEnabledSetting(tx, userId, verifiedCiphertext))) return false;
      await tx.user.update({
        where: { id: userId },
        data: { totpSecretEncrypted: null, totpEnabledAt: null, totpLastStep: null },
      });
      await tx.twoFactorBackupCode.deleteMany({ where: { userId } });
      await tx.twoFactorLoginChallenge.deleteMany({ where: { userId, consumedAt: null } });
      return true;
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

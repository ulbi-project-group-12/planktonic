import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';

export interface TwoFactorUser {
  id: string;
  email: string;
  passwordHash: string;
  totpSecretEncrypted: string | null;
  totpEnabledAt: Date | null;
  totpLastStep: bigint | null;
  deactivatedAt: Date | null;
}

export interface TwoFactorChallenge {
  id: string;
  userId: string;
  passwordHash: string;
  expiresAt: Date;
  consumedAt: Date | null;
  user: { email: string; deactivatedAt: Date | null };
}

const MAX_LIVE_LOGIN_CHALLENGES = 10;

@Injectable()
export class TwoFactorRepository {
  constructor(private readonly prisma: PrismaService) {}

  findUser(userId: string): Promise<TwoFactorUser | null> {
    return this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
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

  savePendingSecret(userId: string, ciphertext: string) {
    return this.prisma.user.update({
      where: { id: userId },
      data: { totpSecretEncrypted: ciphertext, totpEnabledAt: null, totpLastStep: null },
    });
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

  async replaceBackupCodes(userId: string, backupHashes: string[]): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.twoFactorBackupCode.deleteMany({ where: { userId } }),
      this.prisma.twoFactorBackupCode.createMany({
        data: backupHashes.map((codeHash) => ({ userId, codeHash })),
      }),
    ]);
  }

  async disable(userId: string): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: { totpSecretEncrypted: null, totpEnabledAt: null, totpLastStep: null },
      }),
      this.prisma.twoFactorBackupCode.deleteMany({ where: { userId } }),
      this.prisma.twoFactorLoginChallenge.deleteMany({
        where: { userId, consumedAt: null },
      }),
    ]);
  }

  /**
   * Starts a challenge while keeping at most ten live ones per user. Spent and expired rows are
   * deleted rather than kept as audit noise: every row duplicates the password hash of its login.
   */
  createLoginChallenge(
    userId: string,
    ticket: string,
    passwordHash: string,
    expiresAt: Date,
  ): Promise<void> {
    return this.prisma
      .$transaction(async (tx) => {
        const now = new Date();
        await tx.twoFactorLoginChallenge.deleteMany({
          where: { userId, OR: [{ consumedAt: { not: null } }, { expiresAt: { lte: now } }] },
        });
        const live = await tx.twoFactorLoginChallenge.findMany({
          where: { userId, consumedAt: null, expiresAt: { gt: now } },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        });
        const excess = live.length + 1 - MAX_LIVE_LOGIN_CHALLENGES;
        if (excess > 0) {
          await tx.twoFactorLoginChallenge.deleteMany({
            where: { id: { in: live.slice(0, excess).map(({ id }) => id) } },
          });
        }
        await tx.twoFactorLoginChallenge.create({
          data: {
            userId,
            tokenHash: createHash('sha256').update(ticket).digest('hex'),
            passwordHash,
            expiresAt,
          },
        });
      })
      .then(() => undefined);
  }

  findLoginChallenge(ticket: string): Promise<TwoFactorChallenge | null> {
    return this.prisma.twoFactorLoginChallenge.findUnique({
      where: { tokenHash: createHash('sha256').update(ticket).digest('hex') },
      select: {
        id: true,
        userId: true,
        passwordHash: true,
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

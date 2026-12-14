import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { PlatformRole } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import type { Tx } from './two-factor.repository.js';

export interface TwoFactorRecoveryUser {
  id: string;
  email: string;
  locale: string | null;
  emailVerifiedAt: Date | null;
  totpGeneration: number;
  totpEnabledAt: Date | null;
  deactivatedAt: Date | null;
  platformRole: PlatformRole | null;
}

export interface TwoFactorRecoveryChallengeUser {
  id: string;
  userId: string;
  expiresAt: Date;
  consumedAt: Date | null;
  user: TwoFactorRecoveryUser;
}

type RecoveryStatus = 'DRAFT' | 'PENDING' | 'SUPERSEDED' | 'CANCELLED' | 'COMPLETED';

interface LockedRecovery {
  id: string;
  user_id: string;
  status: RecoveryStatus;
  execute_at: Date;
  totp_generation: number;
}

export interface CreateRecoveryResult {
  id: string;
  executeAt: Date;
  supersededIds: string[];
}

export type CancelRecoveryOutcome =
  'cancelled' | 'already_cancelled' | 'superseded' | 'completed' | 'missing';

export type CompleteRecoveryResult =
  | { outcome: 'missing' | 'not_pending' | 'not_due' }
  | {
      outcome: 'cancelled';
      reason: 'platform_admin' | 'two_factor_changed' | 'user_deactivated';
      userId: string;
    }
  | {
      outcome: 'completed';
      user: { id: string; email: string; locale: string | null };
      executeAt: Date;
      revokedSessionIds: string[];
    };

/** sha256 of the one secret of a recovery: its cancellation token. */
export function hashRecoveryCancelToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Rows of delayed two-factor recovery (UL-486). The service never touches Prisma; every status
 * change is conditional or row-locked here, so a cancel and the completion job cannot both win.
 */
@Injectable()
export class TwoFactorRecoveryRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The live half-authenticated sign-in challenge and the account it belongs to. */
  findChallengeUser(ticket: string): Promise<TwoFactorRecoveryChallengeUser | null> {
    return this.prisma.twoFactorLoginChallenge.findUnique({
      where: { tokenHash: createHash('sha256').update(ticket).digest('hex') },
      select: {
        id: true,
        userId: true,
        expiresAt: true,
        consumedAt: true,
        user: {
          select: {
            id: true,
            email: true,
            locale: true,
            emailVerifiedAt: true,
            totpGeneration: true,
            totpEnabledAt: true,
            deactivatedAt: true,
            platformRole: true,
          },
        },
      },
    });
  }

  /**
   * Supersedes the account's active recovery, if any, and creates the new one as DRAFT in one
   * transaction. The user-row lock serializes concurrent requests, and the partial unique index
   * `two_factor_recoveries_one_active_per_user` is the database backstop.
   */
  async createDraft(
    input: {
      userId: string;
      cancelTokenHash: string;
      totpGeneration: number;
      executeAt: Date;
    },
    record: (tx: Tx, created: CreateRecoveryResult) => Promise<unknown>,
  ): Promise<CreateRecoveryResult> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${input.userId}::uuid FOR UPDATE`;
      const superseded = await tx.twoFactorRecovery.updateManyAndReturn({
        where: { userId: input.userId, status: { in: ['DRAFT', 'PENDING'] } },
        data: { status: 'SUPERSEDED' },
        select: { id: true },
      });
      const row = await tx.twoFactorRecovery.create({
        data: {
          userId: input.userId,
          cancelTokenHash: input.cancelTokenHash,
          totpGeneration: input.totpGeneration,
          executeAt: input.executeAt,
        },
        select: { id: true, executeAt: true },
      });
      const created = {
        id: row.id,
        executeAt: row.executeAt,
        supersededIds: superseded.map(({ id }) => id),
      };
      await record(tx, created);
      return created;
    });
  }

  /** Marks the draft live only after its notification letter was accepted by the transport. */
  async activate(id: string): Promise<boolean> {
    const result = await this.prisma.twoFactorRecovery.updateMany({
      where: { id, status: 'DRAFT' },
      data: { status: 'PENDING', activatedAt: new Date() },
    });
    return result.count === 1;
  }

  /** Drops a draft whose letter could not be sent; it was never an executable recovery. */
  async discardDraft(id: string): Promise<void> {
    await this.prisma.twoFactorRecovery.updateMany({
      where: { id, status: 'DRAFT' },
      data: { status: 'SUPERSEDED' },
    });
  }

  /**
   * Cancels through the token of the letter. A repeated click is idempotent; an old token of a
   * superseded request says so instead of pretending it cancelled the newer one.
   */
  async cancelByTokenHash(
    tokenHash: string,
    record: (
      tx: Tx,
      row: { id: string; userId: string; status: 'DRAFT' | 'PENDING' },
    ) => Promise<unknown>,
  ): Promise<CancelRecoveryOutcome> {
    return this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string; user_id: string; status: RecoveryStatus }[]>`
        SELECT id, user_id, status FROM two_factor_recoveries
        WHERE cancel_token_hash = ${tokenHash}
        FOR UPDATE`;
      if (!row) return 'missing';
      if (row.status === 'COMPLETED') return 'completed';
      if (row.status === 'CANCELLED') return 'already_cancelled';
      if (row.status === 'SUPERSEDED') return 'superseded';
      await tx.twoFactorRecovery.update({
        where: { id: row.id },
        data: { status: 'CANCELLED', finishedAt: new Date() },
      });
      await record(tx, { id: row.id, userId: row.user_id, status: row.status });
      return 'cancelled';
    });
  }

  /**
   * Completes exactly this pending recovery after its delay. Platform admins are refused under
   * the user-row lock (ADR-0007 §4), as every path that disables 2FA must be; a generation
   * mismatch means the setting the recovery was bound to is already gone and the row is cancelled.
   * On success the same transaction clears the TOTP state and backup codes, deletes live login
   * challenges, revokes every active session and marks the recovery COMPLETED.
   */
  async complete(
    id: string,
    record: (
      tx: Tx,
      state:
        | {
            kind: 'completed';
            userId: string;
            email: string;
            locale: string | null;
            executeAt: Date;
            revokedSessionIds: string[];
          }
        | { kind: 'cancelled'; userId: string; reason: string },
    ) => Promise<unknown>,
  ): Promise<CompleteRecoveryResult> {
    return this.prisma.$transaction(async (tx) => {
      const [candidate] = await tx.$queryRaw<LockedRecovery[]>`
        SELECT id, user_id, status, execute_at, totp_generation
        FROM two_factor_recoveries WHERE id = ${id}::uuid`;
      if (!candidate) return { outcome: 'missing' };
      if (candidate.status !== 'PENDING') return { outcome: 'not_pending' };

      const [user] = await tx.$queryRaw<
        {
          id: string;
          email: string;
          locale: string | null;
          platform_role: PlatformRole | null;
          totp_generation: number;
          totp_enabled_at: Date | null;
          deactivated_at: Date | null;
        }[]
      >`
        SELECT id, email, locale, platform_role, totp_generation, totp_enabled_at, deactivated_at
        FROM users WHERE id = ${candidate.user_id}::uuid FOR UPDATE`;
      if (!user) return { outcome: 'missing' };

      const [recovery] = await tx.$queryRaw<LockedRecovery[]>`
        SELECT id, user_id, status, execute_at, totp_generation
        FROM two_factor_recoveries WHERE id = ${id}::uuid FOR UPDATE`;
      if (!recovery) return { outcome: 'missing' };
      if (recovery.status !== 'PENDING') return { outcome: 'not_pending' };
      if (recovery.execute_at > new Date()) return { outcome: 'not_due' };

      const refusal =
        user.platform_role !== null
          ? 'platform_admin'
          : user.deactivated_at !== null
            ? 'user_deactivated'
            : user.totp_enabled_at === null || user.totp_generation !== recovery.totp_generation
              ? 'two_factor_changed'
              : null;
      if (refusal !== null) {
        await tx.twoFactorRecovery.update({
          where: { id: recovery.id },
          data: { status: 'CANCELLED', finishedAt: new Date() },
        });
        await record(tx, { kind: 'cancelled', userId: user.id, reason: refusal });
        return { outcome: 'cancelled', reason: refusal, userId: user.id };
      }

      const now = new Date();
      await tx.user.update({
        where: { id: user.id },
        data: {
          totpSecretEncrypted: null,
          totpEnabledAt: null,
          totpLastStep: null,
          totpGeneration: { increment: 1 },
        },
      });
      await tx.twoFactorBackupCode.deleteMany({ where: { userId: user.id } });
      await tx.twoFactorLoginChallenge.deleteMany({ where: { userId: user.id, consumedAt: null } });
      const ended = await tx.session.updateManyAndReturn({
        where: { userId: user.id, revokedAt: null, expiresAt: { gt: now } },
        data: { revokedAt: now },
        select: { id: true },
      });
      await tx.twoFactorRecovery.update({
        where: { id: recovery.id },
        data: { status: 'COMPLETED', finishedAt: now },
      });
      const revokedSessionIds = ended.map((session) => session.id);
      await record(tx, {
        kind: 'completed',
        userId: user.id,
        email: user.email,
        locale: user.locale,
        executeAt: recovery.execute_at,
        revokedSessionIds,
      });
      return {
        outcome: 'completed',
        user: { id: user.id, email: user.email, locale: user.locale },
        executeAt: recovery.execute_at,
        revokedSessionIds,
      };
    });
  }

  /** Due live recoveries whose delayed job was lost or whose worker was down. */
  findDuePending(now: Date, limit: number) {
    return this.prisma.twoFactorRecovery.findMany({
      where: { status: 'PENDING', executeAt: { lte: now } },
      orderBy: { executeAt: 'asc' },
      take: limit,
      select: { id: true, executeAt: true },
    });
  }
}

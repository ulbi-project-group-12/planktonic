import { createHash } from 'node:crypto';
import { REVOKE_TIMEOUT_MS } from '../session/session.repository.js';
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

export type CreateRecoveryOutcome =
  | { status: 'created'; id: string; executeAt: Date; totpGeneration: number }
  | { status: 'deactivated' }
  | { status: 'invalid_challenge' }
  | { status: 'unavailable' };

export type ActivateRecoveryResult =
  | { outcome: 'activated'; userId: string; executeAt: Date; supersededIds: string[] }
  | { outcome: 'already_pending'; userId: string; executeAt: Date }
  | { outcome: 'not_draft' | 'missing' | 'unavailable' };

export interface RecoverableDraftRow {
  id: string;
  userId: string;
  totpGeneration: number;
  executeAt: Date;
  createdAt: Date;
  draftTokenEncrypted: string | null;
  user: TwoFactorRecoveryUser;
}

/** A recovery that has just been cancelled, with the status it had. */
export interface CancelledRecovery {
  id: string;
  userId: string;
  status: 'DRAFT' | 'PENDING';
}

/** Writes the audit row of a cancellation in its transaction. */
export type RecordCancelledRecovery = (tx: Tx, row: CancelledRecovery) => Promise<unknown>;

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

/** The one way a live recovery becomes CANCELLED on request. The caller holds the row's lock. */
async function cancelLocked(
  tx: Tx,
  row: CancelledRecovery,
  record: RecordCancelledRecovery,
): Promise<void> {
  await tx.twoFactorRecovery.update({
    where: { id: row.id },
    data: { status: 'CANCELLED', finishedAt: new Date(), draftTokenEncrypted: null },
  });
  await record(tx, row);
}

/**
 * Cancels every live recovery of the user inside the caller's transaction, for a password reset
 * (UL-811), and returns their ids. A DRAFT counts too: the worker's sweep would activate it later.
 * The caller must hold the user row's lock, which `activate` and `complete` take before the
 * recovery: whichever of them and the caller is second sees what the first one committed.
 */
export async function cancelLiveRecoveries(
  tx: Tx,
  userId: string,
  record: RecordCancelledRecovery,
): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string; status: CancelledRecovery['status'] }[]>`
    SELECT id, status FROM two_factor_recoveries
    WHERE user_id = ${userId}::uuid AND status IN ('DRAFT', 'PENDING')
    ORDER BY id
    FOR UPDATE`;
  for (const { id, status } of rows) await cancelLocked(tx, { id, userId, status }, record);
  return rows.map(({ id }) => id);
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
   * Re-checks account eligibility under the user-row lock and creates the new recovery as DRAFT.
   * Any existing PENDING recovery stays intact until the new letter is accepted and activated, so
   * a failed mail send never cancels an active recovery.
   */
  async createDraft(
    input: {
      userId: string;
      challengeId: string;
      cancelTokenHash: string;
      draftTokenEncrypted: string | null;
      executeAt: Date;
    },
    record: (
      tx: Tx,
      created: { id: string; executeAt: Date; totpGeneration: number },
    ) => Promise<unknown>,
  ): Promise<CreateRecoveryOutcome> {
    return this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<
        {
          id: string;
          platform_role: PlatformRole | null;
          deactivated_at: Date | null;
          email_verified_at: Date | null;
          totp_enabled_at: Date | null;
          totp_generation: number;
        }[]
      >`
        SELECT id, platform_role, deactivated_at, email_verified_at, totp_enabled_at, totp_generation
        FROM users WHERE id = ${input.userId}::uuid FOR UPDATE`;
      if (user?.deactivated_at !== null) return { status: 'deactivated' };
      // Re-check the challenge under the user lock: a TOTP disable while waiting on the limiter
      // deletes unconsumed challenges in its own user-locked transaction.
      const [challenge] = await tx.$queryRaw<
        { id: string; consumed_at: Date | null; expires_at: Date }[]
      >`
        SELECT id, consumed_at, expires_at
        FROM two_factor_login_challenges
        WHERE id = ${input.challengeId}::uuid AND user_id = ${input.userId}::uuid
        FOR UPDATE`;
      if (challenge?.consumed_at !== null || challenge.expires_at <= new Date()) {
        return { status: 'invalid_challenge' };
      }
      if (
        user.platform_role !== null ||
        user.totp_enabled_at === null ||
        user.email_verified_at === null
      ) {
        return { status: 'unavailable' };
      }
      const row = await tx.twoFactorRecovery.create({
        data: {
          userId: input.userId,
          cancelTokenHash: input.cancelTokenHash,
          draftTokenEncrypted: input.draftTokenEncrypted,
          totpGeneration: user.totp_generation,
          executeAt: input.executeAt,
        },
        select: { id: true, executeAt: true, totpGeneration: true },
      });
      await record(tx, row);
      return { status: 'created', ...row };
    });
  }

  /**
   * Marks a confirmed draft PENDING and supersedes any earlier active recovery atomically under the
   * user-row lock. Idempotent if the draft was already activated by a retry or worker sweep.
   */
  async activate(
    id: string,
    record?: (
      tx: Tx,
      state: { userId: string; executeAt: Date; supersededIds: string[] },
    ) => Promise<unknown>,
  ): Promise<ActivateRecoveryResult> {
    return this.prisma.$transaction(async (tx) => {
      const [candidate] = await tx.$queryRaw<LockedRecovery[]>`
        SELECT id, user_id, status, execute_at, totp_generation
        FROM two_factor_recoveries WHERE id = ${id}::uuid`;
      if (!candidate) return { outcome: 'missing' };
      if (candidate.status === 'PENDING') {
        return {
          outcome: 'already_pending',
          userId: candidate.user_id,
          executeAt: candidate.execute_at,
        };
      }
      if (candidate.status !== 'DRAFT') return { outcome: 'not_draft' };

      const [user] = await tx.$queryRaw<
        {
          id: string;
          platform_role: PlatformRole | null;
          deactivated_at: Date | null;
          email_verified_at: Date | null;
          totp_enabled_at: Date | null;
          totp_generation: number;
        }[]
      >`
        SELECT id, platform_role, deactivated_at, email_verified_at, totp_enabled_at, totp_generation
        FROM users WHERE id = ${candidate.user_id}::uuid FOR UPDATE`;
      const [recovery] = await tx.$queryRaw<LockedRecovery[]>`
        SELECT id, user_id, status, execute_at, totp_generation
        FROM two_factor_recoveries WHERE id = ${id}::uuid FOR UPDATE`;
      if (!recovery) return { outcome: 'missing' };
      if (recovery.status === 'PENDING') {
        return {
          outcome: 'already_pending',
          userId: recovery.user_id,
          executeAt: recovery.execute_at,
        };
      }
      if (recovery.status !== 'DRAFT') return { outcome: 'not_draft' };

      if (
        user?.deactivated_at !== null ||
        user.platform_role !== null ||
        user.email_verified_at === null ||
        user.totp_enabled_at === null ||
        user.totp_generation !== recovery.totp_generation
      ) {
        await tx.twoFactorRecovery.update({
          where: { id: recovery.id },
          data: { status: 'SUPERSEDED', draftTokenEncrypted: null },
        });
        return { outcome: 'unavailable' };
      }

      const superseded = await tx.twoFactorRecovery.updateManyAndReturn({
        where: {
          userId: user.id,
          id: { not: recovery.id },
          status: { in: ['PENDING', 'DRAFT'] },
        },
        data: { status: 'SUPERSEDED', draftTokenEncrypted: null },
        select: { id: true },
      });
      await tx.twoFactorRecovery.update({
        where: { id: recovery.id },
        data: { status: 'PENDING', activatedAt: new Date(), draftTokenEncrypted: null },
      });
      const supersededIds = superseded.map((row) => row.id);
      await record?.(tx, { userId: user.id, executeAt: recovery.execute_at, supersededIds });
      return {
        outcome: 'activated',
        userId: user.id,
        executeAt: recovery.execute_at,
        supersededIds,
      };
    });
  }

  /** Drops a draft whose letter could not be sent; it was never an executable recovery. */
  async discardDraft(id: string): Promise<void> {
    await this.prisma.twoFactorRecovery.updateMany({
      where: { id, status: 'DRAFT' },
      data: { status: 'SUPERSEDED', draftTokenEncrypted: null },
    });
  }

  /**
   * Updates `executeAt` on a still-DRAFT recovery before the sweep sends its notice, so a delayed
   * sweep never activates an already-due row. Compare-and-set on the `executeAt` the sweep read:
   * returns false if the row is no longer `DRAFT` or another sweep already moved `executeAt`.
   */
  async updateDraftExecuteAt(
    id: string,
    expectedExecuteAt: Date,
    executeAt: Date,
  ): Promise<boolean> {
    const result = await this.prisma.twoFactorRecovery.updateMany({
      where: { id, status: 'DRAFT', executeAt: expectedExecuteAt },
      data: { executeAt },
    });
    return result.count > 0;
  }

  /**
   * Cancels through the token of the letter. A repeated click is idempotent; an old token of a
   * superseded request says so instead of pretending it cancelled the newer one.
   */
  async cancelByTokenHash(
    tokenHash: string,
    record: RecordCancelledRecovery,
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
      await cancelLocked(tx, { id: row.id, userId: row.user_id, status: row.status }, record);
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
    return this.prisma.$transaction(
      async (tx) => {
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
            totpPendingAt: null,
            totpEnabledAt: null,
            totpLastStep: null,
            totpGeneration: { increment: 1 },
          },
        });
        await tx.twoFactorBackupCode.deleteMany({ where: { userId: user.id } });
        await tx.twoFactorLoginChallenge.deleteMany({
          where: { userId: user.id, consumedAt: null },
        });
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
      },
      { timeout: REVOKE_TIMEOUT_MS },
    );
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

  /**
   * Stale DRAFT recoveries carrying a sealed token so the worker can safely re-confirm mail
   * delivery and activate them after an interrupted request without losing their original schedule.
   */
  findRecoverableDrafts(staleBefore: Date, limit: number): Promise<RecoverableDraftRow[]> {
    return this.prisma.twoFactorRecovery.findMany({
      where: {
        status: 'DRAFT',
        draftTokenEncrypted: { not: null },
        createdAt: { lte: staleBefore },
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: {
        id: true,
        userId: true,
        totpGeneration: true,
        executeAt: true,
        createdAt: true,
        draftTokenEncrypted: true,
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
}

import { Injectable } from '@nestjs/common';
import { withDeadlockRetry } from '../../core/prisma/deadlock.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  cancelLiveRecoveries,
  type RecordCancelledRecovery,
} from '../auth/two-factor/two-factor-recovery.repository.js';

export interface LockedUser {
  id: string;
  deactivatedAt: Date | null;
  platformRole: string | null;
}

/** The admin of the request, for `platformVerdict`. */
export interface LockedCaller {
  platformRole: string | null;
  totpEnabledAt: Date | null;
  adminModeUntil: Date | null;
}

/** Writes of a ban, an unban and a sign-out by a platform admin (UL-565). */
@Injectable()
export class AdminUserActionsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * One change in one transaction, run again when Postgres picks it as a deadlock victim. `work`
   * locks the admin first (`lockCaller`), then the user (`lockUser`), the support sign-ins into the
   * account, its sessions, and the voice states last.
   */
  transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return withDeadlockRetry(() => this.prisma.$transaction(work));
  }

  /**
   * Locks the admin's row, then the session of the request, and reads them after both waits; `null`
   * when the session has ended or the account is closed. A change of the role, of the second factor
   * or of Admin Mode either came first and is seen here, or waits for this transaction. The user
   * goes before the session as in a ban, and the session before the target as in a support sign-in.
   * `SHARE`: two actions of one admin do not wait for each other. Two admins acting on each other
   * can deadlock; the retry of `transaction` ends that with a refusal for both.
   */
  async lockCaller(
    tx: Prisma.TransactionClient,
    userId: string,
    sessionId: string,
  ): Promise<LockedCaller | null> {
    await tx.$queryRaw`SELECT 1 AS locked FROM users WHERE id = ${userId}::uuid FOR SHARE`;
    await tx.$queryRaw`
      SELECT 1 AS locked FROM sessions
      WHERE id = ${sessionId}::uuid AND user_id = ${userId}::uuid
      FOR SHARE`;
    // A statement of its own: the clock is read after the waits (`updateLocked` of the sessions).
    const [caller] = await tx.$queryRaw<LockedCaller[]>`
      SELECT u.platform_role::text AS "platformRole", u.totp_enabled_at AS "totpEnabledAt",
        s.admin_mode_until AS "adminModeUntil"
      FROM users u JOIN sessions s ON s.user_id = u.id
      WHERE u.id = ${userId}::uuid AND u.deactivated_at IS NULL
        AND s.id = ${sessionId}::uuid AND s.revoked_at IS NULL
        AND s.expires_at > clock_timestamp()`;
    return caller ?? null;
  }

  /**
   * Locks the account's row, before anything of the account is read. New sessions, a grant of the
   * platform role and the writes that share-lock their author (sending, workspace changes, voice
   * tokens) wait for it, then see the outcome. `NO KEY`: a row that merely references the user
   * does not wait.
   */
  async lockUser(tx: Prisma.TransactionClient, userId: string): Promise<LockedUser | null> {
    const [user] = await tx.$queryRaw<LockedUser[]>`
      SELECT id, deactivated_at AS "deactivatedAt", platform_role::text AS "platformRole"
      FROM users WHERE id = ${userId}::uuid
      FOR NO KEY UPDATE`;
    return user ?? null;
  }

  /** Closes the account (a time and a reason) or opens it again (`null`). */
  async setDeactivated(
    tx: Prisma.TransactionClient,
    userId: string,
    closed: { at: Date; reason: string } | null,
  ): Promise<void> {
    await tx.user.update({
      where: { id: userId },
      data: { deactivatedAt: closed?.at ?? null, deactivationReason: closed?.reason ?? null },
      select: { id: true },
    });
  }

  /**
   * Revokes every session of the user, an expired one too: the database drops a session's push
   * addresses only when it is revoked. `live` counts those that had not expired.
   */
  async revokeSessions(
    tx: Prisma.TransactionClient,
    userId: string,
    now: Date,
  ): Promise<{ ids: string[]; live: number }> {
    const ended = await tx.session.updateManyAndReturn({
      where: { userId, revokedAt: null },
      data: { revokedAt: now },
      select: { id: true, expiresAt: true },
    });
    return {
      ids: ended.map(({ id }) => id),
      live: ended.filter(({ expiresAt }) => expiresAt > now).length,
    };
  }

  /**
   * Revoked sessions that have not expired: the ones just ended, and those whose sockets may still
   * be open because an earlier call died before it disconnected them.
   */
  async listRevokedSessionIds(
    tx: Prisma.TransactionClient,
    userId: string,
    now: Date,
  ): Promise<string[]> {
    const rows = await tx.session.findMany({
      where: { userId, revokedAt: { not: null }, expiresAt: { gt: now } },
      select: { id: true },
    });
    return rows.map(({ id }) => id);
  }

  /**
   * Drops the sign-ins already started: password reset links, email links with their codes and
   * second-factor steps. Otherwise one from before the ban would work after an unban.
   */
  async deleteStartedSignIns(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    await tx.passwordResetToken.deleteMany({ where: { userId, usedAt: null } });
    await tx.signInLink.deleteMany({ where: { userId, usedAt: null } });
    await tx.twoFactorLoginChallenge.deleteMany({ where: { userId, consumedAt: null } });
  }

  /** Cancels a started two-factor recovery: it would turn the second factor off after an unban. */
  async cancelRecoveries(
    tx: Prisma.TransactionClient,
    userId: string,
    record: RecordCancelledRecovery,
  ): Promise<void> {
    await cancelLiveRecoveries(tx, userId, record);
  }
}

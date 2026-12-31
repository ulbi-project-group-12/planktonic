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
  email: string;
  locale: string | null;
  deactivatedAt: Date | null;
  platformRole: string | null;
}

/** Writes of a ban, an unban and a sign-out by a platform admin (UL-565). */
@Injectable()
export class AdminUserActionsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * One change in one transaction, run again when Postgres picks it as a deadlock victim. `work`
   * locks the user first (`lockUser`), then the support sign-ins into the account, then its
   * sessions, and the voice states last.
   */
  transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return withDeadlockRetry(() => this.prisma.$transaction(work));
  }

  /**
   * Locks the account's row, the first lock of every action here. New sessions, a grant of the
   * platform role and the writes that share-lock their author (sending, workspace changes, voice
   * tokens) wait for it, then see the outcome. `NO KEY`: a row that merely references the user
   * does not wait.
   */
  async lockUser(tx: Prisma.TransactionClient, userId: string): Promise<LockedUser | null> {
    const [user] = await tx.$queryRaw<LockedUser[]>`
      SELECT id, email, locale, deactivated_at AS "deactivatedAt",
        platform_role::text AS "platformRole"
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

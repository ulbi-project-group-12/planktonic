import { Injectable } from '@nestjs/common';
import type { Prisma, ReauthMethod } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';

/** The longest a code may be guessed (CHECK sessions_reauth_code_attempts_check). */
export const REAUTH_CODE_MAX_ATTEMPTS = 5;

export interface ReauthAccount {
  email: string;
  /** 'en' | 'ru' as a string (users_locale_check); null before the first sign-in after UL-451. */
  locale: string | null;
  passwordHash: string;
}

export type CodeCheck = 'accepted' | 'wrong' | 'missing';

/** The re-authentication columns of `sessions` (UL-484). */
@Injectable()
export class ReauthRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Runs `work` in one transaction: the session change and its audit record commit together. */
  transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(work);
  }

  findAccount(userId: string): Promise<ReauthAccount | null> {
    return this.prisma.user.findFirst({
      where: { id: userId, deactivatedAt: null },
      select: { email: true, locale: true, passwordHash: true },
    });
  }

  /** When a live session of this user last re-authenticated; undefined when there is no such session. */
  async findReauthenticatedAt(userId: string, sessionId: string): Promise<Date | null | undefined> {
    const session = await this.prisma.session.findFirst({
      where: { id: sessionId, userId, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { reauthenticatedAt: true },
    });
    return session ? session.reauthenticatedAt : undefined;
  }

  /** Replaces the session's live code; false when the session ended meanwhile. */
  async storeCode(
    userId: string,
    sessionId: string,
    codeHash: string,
    expiresAt: Date,
  ): Promise<boolean> {
    const result = await this.prisma.session.updateMany({
      where: { id: sessionId, userId, revokedAt: null, expiresAt: { gt: new Date() } },
      data: { reauthCodeHash: codeHash, reauthCodeExpiresAt: expiresAt, reauthCodeAttempts: 0 },
    });
    return result.count === 1;
  }

  /**
   * Checks a code against the session's live one under the row lock, inside the caller's
   * transaction, so two parallel guesses cannot both pass or both count once. A right code is
   * spent (cleared); a wrong one counts, and the code dies at {@link REAUTH_CODE_MAX_ATTEMPTS}.
   * `missing`: no live code (never sent, expired, spent or guessed out).
   */
  async checkCode(
    tx: Prisma.TransactionClient,
    userId: string,
    sessionId: string,
    matches: (codeHash: string) => boolean,
  ): Promise<CodeCheck> {
    const [row] = await tx.$queryRaw<
      {
        reauth_code_hash: string | null;
        reauth_code_expires_at: Date | null;
        reauth_code_attempts: number;
      }[]
    >`
      SELECT reauth_code_hash, reauth_code_expires_at, reauth_code_attempts FROM sessions
      WHERE id = ${sessionId}::uuid AND user_id = ${userId}::uuid
        AND revoked_at IS NULL AND expires_at > now()
      FOR UPDATE`;
    if (
      !row?.reauth_code_hash ||
      !row.reauth_code_expires_at ||
      row.reauth_code_expires_at <= new Date() ||
      row.reauth_code_attempts >= REAUTH_CODE_MAX_ATTEMPTS
    ) {
      return 'missing';
    }
    if (matches(row.reauth_code_hash)) {
      await tx.session.update({
        where: { id: sessionId },
        data: { reauthCodeHash: null, reauthCodeExpiresAt: null, reauthCodeAttempts: 0 },
      });
      return 'accepted';
    }
    await tx.session.update({
      where: { id: sessionId },
      data: { reauthCodeAttempts: { increment: 1 } },
    });
    return 'wrong';
  }

  /** Opens a fresh window on a live session of this user; false when the session ended meanwhile. */
  async markReauthenticated(
    tx: Prisma.TransactionClient,
    userId: string,
    sessionId: string,
    method: ReauthMethod,
    at: Date,
  ): Promise<boolean> {
    const result = await tx.session.updateMany({
      where: { id: sessionId, userId, revokedAt: null, expiresAt: { gt: new Date() } },
      data: { reauthenticatedAt: at, reauthMethod: method },
    });
    return result.count === 1;
  }
}

import { Injectable } from '@nestjs/common';
import type { Locale } from '@app/contracts';
import { PrismaService } from '../../../core/prisma/prisma.service.js';

export interface CreateSessionData {
  id: string;
  userId: string;
  browser: string | null;
  os: string | null;
  refreshTokenHash: string;
  expiresAt: Date;
}

@Injectable()
export class SessionRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Inserts a session. With `fillLocale`, an account without a saved language (created before
   * UL-451) gets it in the same transaction: a sign-in whose session is not written saves nothing.
   */
  async create(data: CreateSessionData, fillLocale?: Locale) {
    if (!fillLocale) return this.prisma.session.create({ data });
    const [, session] = await this.prisma.$transaction([
      this.prisma.user.updateMany({
        where: { id: data.userId, locale: null },
        data: { locale: fillLocale },
      }),
      this.prisma.session.create({ data }),
    ]);
    return session;
  }

  /**
   * Inserts a password login's session only if the account still has the password hash that was
   * verified, read under the user-row lock. The first email proof (claimEmailOwnership) replaces
   * the hash and revokes every session under the same lock, so a login that verified the old
   * password just before that proof cannot add a session the sweep never saw. Returns false, and
   * writes nothing, when the hash changed meanwhile.
   */
  async createIfPasswordUnchanged(
    data: CreateSessionData,
    verifiedPasswordHash: string,
    fillLocale?: Locale,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<{ password_hash: string }[]>`
        SELECT password_hash FROM users
        WHERE id = ${data.userId}::uuid AND deactivated_at IS NULL FOR UPDATE`;
      if (user?.password_hash !== verifiedPasswordHash) return false;
      if (fillLocale) {
        await tx.user.updateMany({
          where: { id: data.userId, locale: null },
          data: { locale: fillLocale },
        });
      }
      await tx.session.create({ data });
      return true;
    });
  }

  findActiveById(id: string) {
    return this.prisma.session.findFirst({
      where: {
        id,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
    });
  }

  findActiveByIdWithUser(id: string) {
    return this.prisma.session.findFirst({
      where: {
        id,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      include: { user: true },
    });
  }

  async rotateRefreshToken(
    id: string,
    oldHash: string,
    newHash: string,
    now: Date,
  ): Promise<boolean> {
    const [result] = await this.prisma.$transaction([
      this.prisma.session.updateMany({
        where: {
          id,
          revokedAt: null,
          expiresAt: { gt: now },
          refreshTokenHash: oldHash,
        },
        data: { refreshTokenHash: newHash, lastUsedAt: now },
      }),
    ]);
    return result.count > 0;
  }

  revoke(id: string, now: Date) {
    return this.prisma.session.updateMany({
      where: { id, revokedAt: null },
      data: { revokedAt: now },
    });
  }

  /** Whether the session belongs to this user and has been revoked. */
  async isRevokedOwned(id: string, userId: string): Promise<boolean> {
    const session = await this.prisma.session.findFirst({
      where: { id, userId, revokedAt: { not: null } },
      select: { id: true },
    });
    return session !== null;
  }

  /** Whether the session exists and belongs to this user, revoked or not. */
  async isOwned(id: string, userId: string): Promise<boolean> {
    const session = await this.prisma.session.findFirst({
      where: { id, userId },
      select: { id: true },
    });
    return session !== null;
  }

  /** Ends the session only when it belongs to this user. Ending an ended session changes nothing. */
  revokeOwned(id: string, userId: string, now: Date) {
    return this.prisma.session.updateMany({
      where: { id, userId, revokedAt: null },
      data: { revokedAt: now },
    });
  }
}

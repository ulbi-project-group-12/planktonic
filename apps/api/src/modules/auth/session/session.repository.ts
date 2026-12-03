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

  findActiveByUserId(userId: string) {
    return this.prisma.session.findMany({
      where: {
        userId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { lastUsedAt: 'desc' },
      select: {
        id: true,
        browser: true,
        os: true,
        createdAt: true,
        lastUsedAt: true,
      },
    });
  }

  /**
   * Revokes every active session of the user except `keepSessionId` in one statement and returns
   * the ids it ended: a session ended concurrently (or already expired) is not counted.
   */
  async revokeOtherOwned(userId: string, keepSessionId: string, now: Date): Promise<string[]> {
    const ended = await this.prisma.session.updateManyAndReturn({
      where: {
        userId,
        id: { not: keepSessionId },
        revokedAt: null,
        expiresAt: { gt: now },
      },
      data: { revokedAt: now },
      select: { id: true },
    });
    return ended.map((session) => session.id);
  }

  /**
   * Ids of the user's sessions other than `keepSessionId` that are revoked but not yet expired: the
   * ones whose sockets may still be open if an earlier revoke died before it disconnected them.
   */
  async findRevokedUnexpiredOwnedIds(
    userId: string,
    keepSessionId: string,
    now: Date,
  ): Promise<string[]> {
    const rows = await this.prisma.session.findMany({
      where: {
        userId,
        id: { not: keepSessionId },
        revokedAt: { not: null },
        expiresAt: { gt: now },
      },
      select: { id: true },
    });
    return rows.map((row) => row.id);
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

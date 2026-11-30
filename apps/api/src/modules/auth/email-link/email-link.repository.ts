import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';

export interface NewSignInLink {
  id: string;
  userId: string;
  tokenHash: string;
  codeHash: string;
  requestIp: string | null;
  requestUserAgent: string | null;
  expiresAt: Date;
}

export interface LiveSignInLink {
  id: string;
  userId: string;
  codeHash: string;
}

/** Expired links are kept this long (for support questions), then the next request drops them. */
const KEEP_EXPIRED_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class EmailLinkRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The active account with this address (case-insensitive), with the address as stored. */
  async findActiveUserByEmail(email: string): Promise<{ id: string; email: string } | null> {
    const [user] = await this.prisma.$queryRaw<{ id: string; email: string }[]>`
      SELECT id, email FROM users WHERE lower(email) = lower(${email}) AND deactivated_at IS NULL`;
    return user ?? null;
  }

  /**
   * Stores a new link and supersedes the user's live one in one transaction. The user row is
   * locked first, so two concurrent requests for one user queue up instead of racing on the
   * one-live-link index.
   */
  async replaceLiveLink(link: NewSignInLink, now: Date): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${link.userId}::uuid FOR UPDATE`;
      await tx.signInLink.updateMany({
        where: { userId: link.userId, usedAt: null, supersededAt: null },
        data: { supersededAt: now },
      });
      await tx.signInLink.deleteMany({
        where: {
          userId: link.userId,
          expiresAt: { lt: new Date(now.getTime() - KEEP_EXPIRED_MS) },
        },
      });
      await tx.signInLink.create({ data: { ...link, createdAt: now } });
    });
  }

  /** The link with this token hash whose user is still active, if any (live or not). */
  findByTokenHash(tokenHash: string) {
    return this.prisma.signInLink.findFirst({
      where: { tokenHash, user: { deactivatedAt: null } },
      select: { id: true, userId: true },
    });
  }

  /** The user's live link whose code still accepts tries. */
  findLiveForCode(userId: string, now: Date, maxAttempts: number): Promise<LiveSignInLink | null> {
    return this.prisma.signInLink.findFirst({
      where: {
        userId,
        usedAt: null,
        supersededAt: null,
        expiresAt: { gt: now },
        codeAttempts: { lt: maxAttempts },
      },
      select: { id: true, userId: true, codeHash: true },
    });
  }

  /** Wrong codes entered for the user's links created since `since`. */
  async wrongCodesSince(userId: string, since: Date): Promise<number> {
    const result = await this.prisma.signInLink.aggregate({
      where: { userId, createdAt: { gt: since } },
      _sum: { codeAttempts: true },
    });
    return result._sum.codeAttempts ?? 0;
  }

  async countWrongCode(id: string): Promise<void> {
    await this.prisma.signInLink.update({
      where: { id },
      data: { codeAttempts: { increment: 1 } },
    });
  }

  /**
   * Spends the link: one conditional UPDATE, so of two concurrent uses exactly one wins. The code
   * path passes `maxAttempts`, so a code that ran out of tries cannot be spent; the token can.
   */
  async claim(id: string, now: Date, maxAttempts?: number): Promise<boolean> {
    const { count } = await this.prisma.signInLink.updateMany({
      where: {
        id,
        usedAt: null,
        supersededAt: null,
        expiresAt: { gt: now },
        ...(maxAttempts === undefined ? {} : { codeAttempts: { lt: maxAttempts } }),
      },
      data: { usedAt: now },
    });
    return count === 1;
  }

  /** The letter reached its owner, so the address is proven (first time only). */
  async markEmailVerified(userId: string, now: Date): Promise<void> {
    await this.prisma.user.updateMany({
      where: { id: userId, emailVerifiedAt: null },
      data: { emailVerifiedAt: now },
    });
  }
}

import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/** The `sessions.admin_mode_until` column (UL-544, ADR-0007 §4). */
@Injectable()
export class AdminModeRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Runs `work` in one transaction: the session change and its audit record commit together. */
  transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(work);
  }

  /** The Admin Mode deadline of a live session of this user; null when closed or unknown. */
  async findUntil(userId: string, sessionId: string): Promise<Date | null> {
    const session = await this.prisma.session.findFirst({
      where: { id: sessionId, userId, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { adminModeUntil: true },
    });
    return session?.adminModeUntil ?? null;
  }

  /**
   * Opens the mode on a live session of this user, inside the caller's transaction (the audit
   * record shares it). False when the session ended meanwhile: nothing is written then.
   */
  async open(
    tx: Prisma.TransactionClient,
    userId: string,
    sessionId: string,
    until: Date,
  ): Promise<boolean> {
    const result = await tx.session.updateMany({
      where: { id: sessionId, userId, revokedAt: null, expiresAt: { gt: new Date() } },
      data: { adminModeUntil: until },
    });
    return result.count === 1;
  }

  /**
   * Closes the mode, inside the caller's transaction. Returns the deadline it cleared, or null
   * when there was nothing to close (already closed, or the session is not this user's). The row
   * is locked first, so two parallel exits record one closing, not two.
   */
  async close(
    tx: Prisma.TransactionClient,
    userId: string,
    sessionId: string,
  ): Promise<Date | null> {
    const [row] = await tx.$queryRaw<{ admin_mode_until: Date | null }[]>`
      SELECT admin_mode_until FROM sessions
      WHERE id = ${sessionId}::uuid AND user_id = ${userId}::uuid
      FOR UPDATE`;
    if (!row?.admin_mode_until) return null;
    await tx.session.update({ where: { id: sessionId }, data: { adminModeUntil: null } });
    return row.admin_mode_until;
  }
}

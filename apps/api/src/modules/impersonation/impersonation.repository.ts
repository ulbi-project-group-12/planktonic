import { Injectable } from '@nestjs/common';
import { type ImpersonationEndReason, Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

export interface ParentSession {
  adminModeUntil: Date | null;
}

export interface ImpersonationTarget {
  id: string;
  name: string;
  email: string;
  locale: string | null;
  deactivatedAt: Date | null;
  platformRole: string | null;
}

export interface EndedImpersonation {
  id: string;
  adminUserId: string;
  targetUserId: string;
  sessionId: string | null;
}

/** `impersonations` and the impersonation `sessions` row (UL-550, ADR-0007 §7). */
@Injectable()
export class ImpersonationRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** One transaction: the sessions row, the impersonations row and the audit record commit together. */
  transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(work);
  }

  /** The admin's own live session, locked: its Admin Mode bounds the sign-in. */
  async lockParent(
    tx: Prisma.TransactionClient,
    adminUserId: string,
    sessionId: string,
  ): Promise<ParentSession | null> {
    const [row] = await tx.$queryRaw<{ admin_mode_until: Date | null }[]>`
      SELECT admin_mode_until FROM sessions
      WHERE id = ${sessionId}::uuid AND user_id = ${adminUserId}::uuid
        AND revoked_at IS NULL AND expires_at > now() AND impersonator_id IS NULL
      FOR UPDATE`;
    return row ? { adminModeUntil: row.admin_mode_until } : null;
  }

  /** The user to sign in as, locked against a concurrent deactivation or role grant. */
  async lockTarget(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<ImpersonationTarget | null> {
    const [row] = await tx.$queryRaw<
      {
        id: string;
        name: string;
        email: string;
        locale: string | null;
        deactivated_at: Date | null;
        platform_role: string | null;
      }[]
    >`
      SELECT id, name, email, locale, deactivated_at, platform_role FROM users
      WHERE id = ${userId}::uuid
      FOR UPDATE`;
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      locale: row.locale,
      deactivatedAt: row.deactivated_at,
      platformRole: row.platform_role,
    };
  }

  /**
   * Creates the session (no refresh token: it can never be extended) and the impersonation row.
   * False when the admin already has an active one (the partial unique index decides, so two
   * parallel starts cannot both win).
   */
  async create(
    tx: Prisma.TransactionClient,
    data: {
      impersonationId: string;
      sessionId: string;
      adminUserId: string;
      targetUserId: string;
      parentSessionId: string;
      reason: string;
      ticketRef: string;
      handoffHash: string;
      handoffExpiresAt: Date;
      expiresAt: Date;
    },
  ): Promise<boolean> {
    const active = await tx.impersonation.count({
      where: { adminUserId: data.adminUserId, endedAt: null },
    });
    if (active > 0) return false;
    await tx.session.create({
      data: {
        id: data.sessionId,
        userId: data.targetUserId,
        impersonatorId: data.adminUserId,
        parentSessionId: data.parentSessionId,
        refreshTokenHash: null,
        browser: null,
        os: null,
        expiresAt: data.expiresAt,
      },
    });
    try {
      await tx.impersonation.create({
        data: {
          id: data.impersonationId,
          adminUserId: data.adminUserId,
          targetUserId: data.targetUserId,
          parentSessionId: data.parentSessionId,
          sessionId: data.sessionId,
          reason: data.reason,
          ticketRef: data.ticketRef,
          handoffHash: data.handoffHash,
          handoffExpiresAt: data.handoffExpiresAt,
          expiresAt: data.expiresAt,
        },
      });
    } catch (error) {
      // impersonations_one_active_per_admin: a parallel start committed first.
      if (isUniqueViolation(error)) return false;
      throw error;
    }
    return true;
  }

  /**
   * Spends a handoff ticket once: the first caller gets the session, every later one nothing.
   * Only while the sign-in is still open and the ticket fresh.
   */
  async spendHandoff(
    handoffHash: string,
  ): Promise<{ sessionId: string; targetUserId: string; expiresAt: Date } | null> {
    const [row] = await this.prisma.$queryRaw<
      { session_id: string | null; target_user_id: string; expires_at: Date }[]
    >`
      UPDATE impersonations SET handoff_hash = NULL, handoff_expires_at = NULL
      WHERE handoff_hash = ${handoffHash} AND handoff_expires_at > now()
        AND ended_at IS NULL AND expires_at > now()
      RETURNING session_id, target_user_id, expires_at`;
    if (!row?.session_id) return null;
    return {
      sessionId: row.session_id,
      targetUserId: row.target_user_id,
      expiresAt: row.expires_at,
    };
  }

  /** What the impersonation session shows about itself. */
  findStatus(impersonationId: string) {
    return this.prisma.impersonation.findFirst({
      where: { id: impersonationId, endedAt: null },
      select: {
        id: true,
        targetUserId: true,
        reason: true,
        ticketRef: true,
        startedAt: true,
        expiresAt: true,
        admin: { select: { name: true } },
      },
    });
  }

  /**
   * Ends one open sign-in inside the caller's transaction: the row gets its end and reason, the
   * session is revoked. Null when it was already ended (a parallel stop or sweep won).
   */
  async end(
    tx: Prisma.TransactionClient,
    impersonationId: string,
    reason: ImpersonationEndReason,
  ): Promise<EndedImpersonation | null> {
    const [row] = await tx.$queryRaw<
      { id: string; admin_user_id: string; target_user_id: string; session_id: string | null }[]
    >`
      UPDATE impersonations SET ended_at = now(), end_reason = ${reason}::impersonation_end_reason,
        handoff_hash = NULL, handoff_expires_at = NULL
      WHERE id = ${impersonationId}::uuid AND ended_at IS NULL
      RETURNING id, admin_user_id, target_user_id, session_id`;
    if (!row) return null;
    if (row.session_id) {
      await tx.session.updateMany({
        where: { id: row.session_id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    return {
      id: row.id,
      adminUserId: row.admin_user_id,
      targetUserId: row.target_user_id,
      sessionId: row.session_id,
    };
  }

  /** What the user's notice of an ended sign-in says, and where it goes. */
  async findNotice(impersonationId: string) {
    const row = await this.prisma.impersonation.findUnique({
      where: { id: impersonationId },
      select: {
        reason: true,
        ticketRef: true,
        endedAt: true,
        target: { select: { id: true, email: true, locale: true } },
      },
    });
    return row;
  }

  /** The open sign-ins of one admin (stop from the admin side). */
  async findOpenByAdmin(adminUserId: string, impersonationId: string): Promise<boolean> {
    const count = await this.prisma.impersonation.count({
      where: { id: impersonationId, adminUserId, endedAt: null },
    });
    return count > 0;
  }

  /** Every open sign-in: the switch turned it off (ADR-0007 §7.9). */
  async listOpenIds(tx?: Prisma.TransactionClient): Promise<string[]> {
    const client = tx ?? this.prisma;
    const rows = await client.impersonation.findMany({
      where: { endedAt: null },
      select: { id: true },
    });
    return rows.map(({ id }) => id);
  }

  /** The open sign-ins into one account, in id order. */
  async listOpenIdsInto(tx: Prisma.TransactionClient, targetUserId: string): Promise<string[]> {
    const rows = await tx.impersonation.findMany({
      where: { targetUserId, endedAt: null },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return rows.map(({ id }) => id);
  }

  /**
   * Open sign-ins that no longer hold, with the reason: their 30 minutes or the admin's Admin
   * Mode ran out (EXPIRED), the admin's session ended or the admin lost the role or was
   * deactivated (PARENT_ENDED), or the user revoked the session (USER_ENDED). The verifier already refuses them; this ends them for good.
   */
  async listStale(adminUserId?: string): Promise<{ id: string; reason: ImpersonationEndReason }[]> {
    const ofAdmin = adminUserId
      ? Prisma.sql`AND i.admin_user_id = ${adminUserId}::uuid`
      : Prisma.empty;
    return this.prisma.$queryRaw<{ id: string; reason: ImpersonationEndReason }[]>`
      SELECT i.id,
        CASE
          -- Revoked while open: only the user (Settings → Sessions) does that; end() revokes after.
          WHEN s.id IS NULL OR s.revoked_at IS NOT NULL THEN 'USER_ENDED'::impersonation_end_reason
          WHEN p.id IS NULL OR p.revoked_at IS NOT NULL OR p.expires_at <= now()
            OR a.deactivated_at IS NOT NULL OR a.platform_role IS NULL
            THEN 'PARENT_ENDED'::impersonation_end_reason
          ELSE 'EXPIRED'::impersonation_end_reason
        END AS reason
      FROM impersonations i
      LEFT JOIN sessions s ON s.id = i.session_id
      LEFT JOIN sessions p ON p.id = i.parent_session_id
      JOIN users a ON a.id = i.admin_user_id
      WHERE i.ended_at IS NULL ${ofAdmin} AND (
        i.expires_at <= now() OR s.id IS NULL OR s.revoked_at IS NOT NULL
        OR p.id IS NULL OR p.revoked_at IS NOT NULL OR p.expires_at <= now()
        OR p.admin_mode_until IS NULL OR p.admin_mode_until <= now()
        OR a.deactivated_at IS NOT NULL OR a.platform_role IS NULL
      )`;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
}

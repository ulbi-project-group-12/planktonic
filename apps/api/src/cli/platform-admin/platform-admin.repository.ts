import { Injectable } from '@nestjs/common';
import { type Prisma, PlatformRole } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

export type Tx = Prisma.TransactionClient;

/** A user as the platform-admin commands see it, read under the user-row lock. */
export interface PlatformAdminCandidate {
  id: string;
  email: string;
  name: string;
  platformRole: PlatformRole | null;
  emailVerifiedAt: Date | null;
  totpEnabledAt: Date | null;
  deactivatedAt: Date | null;
}

export interface PlatformAdminRow {
  id: string;
  email: string;
  name: string;
  totpEnabledAt: Date | null;
  deactivatedAt: Date | null;
}

export interface MembershipCounts {
  workspaces: number;
  projects: number;
  channels: number;
}

/**
 * Data access of the `platform-admin` CLI commands (UL-543). Every write goes through `transaction`
 * and starts with `lockUserByEmail`, the same `SELECT … FOR UPDATE` of the user row that
 * `workspace.create`, `workspace.invite.accept` and turning 2FA off take (ADR-0007 decision 1.3,
 * §4): a membership or a 2FA change cannot slip in between a check and the role write.
 */
@Injectable()
export class PlatformAdminRepository {
  constructor(private readonly prisma: PrismaService) {}

  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(fn);
  }

  /** Emails are unique case-insensitively (users_email_lower_key), so the lookup is too. */
  async lockUserByEmail(tx: Tx, email: string): Promise<PlatformAdminCandidate | null> {
    const [row] = await tx.$queryRaw<
      {
        id: string;
        email: string;
        name: string;
        platform_role: PlatformRole | null;
        email_verified_at: Date | null;
        totp_enabled_at: Date | null;
        deactivated_at: Date | null;
      }[]
    >`
      SELECT id, email, name, platform_role, email_verified_at, totp_enabled_at, deactivated_at
      FROM users
      WHERE lower(email) = lower(${email})
      FOR UPDATE`;
    if (row === undefined) return null;
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      platformRole: row.platform_role,
      emailVerifiedAt: row.email_verified_at,
      totpEnabledAt: row.totp_enabled_at,
      deactivatedAt: row.deactivated_at,
    };
  }

  async countMemberships(tx: Tx, userId: string): Promise<MembershipCounts> {
    const [workspaces, projects, channels] = await Promise.all([
      tx.workspaceMember.count({ where: { userId } }),
      tx.projectMember.count({ where: { userId } }),
      tx.channelMember.count({ where: { userId } }),
    ]);
    return { workspaces, projects, channels };
  }

  async setPlatformRole(tx: Tx, userId: string, role: PlatformRole | null): Promise<void> {
    await tx.user.update({ where: { id: userId }, data: { platformRole: role } });
  }

  /**
   * Turns 2FA off the way the settings page does (two-factor.repository.ts `disable`): the secret,
   * the recovery codes and the pending sign-in challenges go, so the next setup starts clean.
   */
  async resetTwoFactor(tx: Tx, userId: string): Promise<{ backupCodes: number }> {
    await tx.user.update({
      where: { id: userId },
      data: {
        totpSecretEncrypted: null,
        totpPendingAt: null,
        totpEnabledAt: null,
        totpLastStep: null,
        totpGeneration: { increment: 1 },
      },
    });
    const { count } = await tx.twoFactorBackupCode.deleteMany({ where: { userId } });
    await tx.twoFactorLoginChallenge.deleteMany({ where: { userId, consumedAt: null } });
    return { backupCodes: count };
  }

  listAdmins(tx: Tx): Promise<PlatformAdminRow[]> {
    return tx.user.findMany({
      where: { platformRole: { not: null } },
      select: { id: true, email: true, name: true, totpEnabledAt: true, deactivatedAt: true },
      orderBy: { email: 'asc' },
    });
  }
}

import { Injectable } from '@nestjs/common';
import { type AuditActor, AuditService } from '../../core/audit/audit.service.js';
import type { PlatformRole } from '../../generated/prisma/client.js';
import {
  type PlatformAdminCandidate,
  PlatformAdminRepository,
  type PlatformAdminRow,
  type Tx,
} from './platform-admin.repository.js';

export type CliActor = Extract<AuditActor, { kind: 'cli' }>;

const PLATFORM_ADMIN: PlatformRole = 'PLATFORM_ADMIN';

/**
 * A refusal the operator can act on: a stable code, a sentence for the terminal and, when there is
 * one, what to do instead. The CLI prints it and exits with 1; nothing was written.
 */
export class PlatformAdminError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = 'PlatformAdminError';
  }
}

export interface CommandInput {
  email: string;
  reason: string | null;
  actor: CliActor;
}

export interface ChangedUser {
  id: string;
  email: string;
}

/**
 * The `platform-admin` commands of the server CLI (UL-543, ADR-0007 §3). Each one is a single
 * transaction: lock the user row, check, write, record to `audit_log`. A refused check throws
 * before any write, a failed audit record rolls the change back (AuditService is fail-closed).
 */
@Injectable()
export class PlatformAdminService {
  constructor(
    private readonly repository: PlatformAdminRepository,
    private readonly audit: AuditService,
  ) {}

  /**
   * Grants PLATFORM_ADMIN only to an active account with a confirmed email, 2FA enabled and no
   * membership anywhere: the platform admin is a separate account (ADR-0007 decisions 1.2–1.3).
   */
  grant({ email, reason, actor }: CommandInput): Promise<ChangedUser> {
    return this.repository.transaction(async (tx) => {
      const user = await this.findUser(tx, email);
      if (user.platformRole !== null) {
        throw new PlatformAdminError(
          'platform.already_admin',
          `${user.email} is already a platform admin`,
        );
      }
      if (user.deactivatedAt !== null) {
        throw new PlatformAdminError(
          'platform.user_deactivated',
          `${user.email} is deactivated`,
          'Only an active account can be a platform admin.',
        );
      }
      if (user.emailVerifiedAt === null) {
        throw new PlatformAdminError(
          'platform.email_not_verified',
          `${user.email} has not confirmed the email address`,
          'Sign in as this user and confirm the address from the letter, then run grant again.',
        );
      }
      if (user.totpEnabledAt === null) {
        throw new PlatformAdminError(
          'platform.two_factor_required',
          `${user.email} has no two-factor authentication`,
          'Sign in as this user, turn on 2FA in the account settings, then run grant again.',
        );
      }
      const memberships = await this.repository.countMemberships(tx, user.id);
      const total = memberships.workspaces + memberships.projects + memberships.channels;
      if (total > 0) {
        throw new PlatformAdminError(
          'platform.admin_has_no_workspace_roles',
          `${user.email} is a member of ${String(memberships.workspaces)} workspace(s), ` +
            `${String(memberships.projects)} project(s) and ` +
            `${String(memberships.channels)} channel(s)`,
          'A platform admin has no workspace roles. Create a separate account for administration ' +
            '(a new email), confirm it, turn on 2FA and grant the role to that account.',
        );
      }

      await this.repository.setPlatformRole(tx, user.id, PLATFORM_ADMIN);
      await this.audit.record(tx, {
        actor,
        action: 'platform_role.grant',
        target: { type: 'user', id: user.id },
        subjectUserId: user.id,
        before: { platformRole: null },
        after: { platformRole: PLATFORM_ADMIN },
        reason,
      });
      return { id: user.id, email: user.email };
    });
  }

  revoke({ email, reason, actor }: CommandInput): Promise<ChangedUser> {
    return this.repository.transaction(async (tx) => {
      const user = await this.findAdmin(tx, email);
      await this.repository.setPlatformRole(tx, user.id, null);
      await this.audit.record(tx, {
        actor,
        action: 'platform_role.revoke',
        target: { type: 'user', id: user.id },
        subjectUserId: user.id,
        before: { platformRole: user.platformRole },
        after: { platformRole: null },
        reason,
      });
      return { id: user.id, email: user.email };
    });
  }

  /**
   * The only way to turn off 2FA of a platform admin (ADR-0007 §4, decision 1.4): settings and
   * email recovery refuse while the role is there. The role stays; without 2FA the platform
   * guard answers `platform.two_factor_required` until the admin sets it up again.
   */
  resetTwoFactor({ email, reason, actor }: CommandInput): Promise<ChangedUser> {
    return this.repository.transaction(async (tx) => {
      const user = await this.findAdmin(tx, email);
      if (user.totpEnabledAt === null) {
        throw new PlatformAdminError(
          'platform.two_factor_not_enabled',
          `${user.email} has no two-factor authentication to reset`,
        );
      }
      const { backupCodes } = await this.repository.resetTwoFactor(tx, user.id);
      await this.audit.record(tx, {
        actor,
        action: 'two_factor.reset',
        target: { type: 'user', id: user.id },
        subjectUserId: user.id,
        before: { twoFactorEnabled: true },
        after: { twoFactorEnabled: false },
        reason,
        meta: { backupCodesDeleted: backupCodes },
      });
      return { id: user.id, email: user.email };
    });
  }

  /** Reading the list is recorded too: every CLI command leaves a trace (ADR-0007 §3). */
  list({ actor }: { actor: CliActor }): Promise<PlatformAdminRow[]> {
    return this.repository.transaction(async (tx) => {
      const admins = await this.repository.listAdmins(tx);
      await this.audit.record(tx, {
        actor,
        action: 'platform_role.list',
        meta: { count: admins.length },
      });
      return admins;
    });
  }

  private async findUser(tx: Tx, email: string): Promise<PlatformAdminCandidate> {
    const user = await this.repository.lockUserByEmail(tx, email);
    if (user === null) {
      throw new PlatformAdminError(
        'platform.user_not_found',
        `no user with the email ${email}`,
        'The person registers in the app first; then run the command with that email.',
      );
    }
    return user;
  }

  private async findAdmin(tx: Tx, email: string): Promise<PlatformAdminCandidate> {
    const user = await this.findUser(tx, email);
    if (user.platformRole === null) {
      throw new PlatformAdminError('platform.not_admin', `${user.email} is not a platform admin`);
    }
    return user;
  }
}

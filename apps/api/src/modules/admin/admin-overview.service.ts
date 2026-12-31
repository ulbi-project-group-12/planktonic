import { Injectable } from '@nestjs/common';
import type {
  AdminStatsResponse,
  AdminUser,
  AdminUserDetailsResponse,
  AdminUsersQuery,
  AdminUsersResponse,
} from '@app/contracts';
import { AuditService } from '../../core/audit/audit.service.js';
import { apiError } from '../../core/errors/api-error.js';
import type { AdminRequestFacts } from './admin-mode.service.js';
import { AdminOverviewRepository, type AdminUserRow } from './admin-overview.repository.js';

const DAY_MS = 24 * 60 * 60 * 1000;

interface Caller {
  userId: string;
  sessionId: string;
  request: AdminRequestFacts;
}

function item(row: AdminUserRow): AdminUser {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: row.emailVerifiedAt !== null,
    deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
    twoFactorEnabled: row.totpEnabledAt !== null,
    platformRole: row.platformRole,
    lastActiveAt: row.lastActiveAt?.toISOString() ?? null,
    workspaceCount: row.workspaceCount,
  };
}

/** The card of one user; `sessionId` is the session of the admin who reads it. */
export function userCard(
  found: NonNullable<Awaited<ReturnType<AdminOverviewRepository['user']>>>,
  sessionId: string,
): AdminUserDetailsResponse {
  return {
    ...item(found),
    deactivationReason: found.deactivationReason,
    tz: found.tz,
    locale: found.locale,
    signIn: {
      // Accounts made by a provider or an email link hold a placeholder, not a password.
      password: found.passwordHash.startsWith('$argon2id$'),
      passkeys: found.passkeys,
      providers: found.providers.map((account) => ({
        provider: account.provider,
        login: account.providerLogin,
      })),
      twoFactorEnabled: found.totpEnabledAt !== null,
    },
    workspaces: found.memberships.map(({ role, workspace }) => ({ ...workspace, role })),
    sessions: found.sessions.map((session) => ({
      id: session.id,
      createdAt: session.createdAt.toISOString(),
      lastUsedAt: session.lastUsedAt.toISOString(),
      expiresAt: session.expiresAt.toISOString(),
      current: session.id === sessionId,
    })),
  };
}

/** The admin overview (UL-564): counters, the users list and one user's card. */
@Injectable()
export class AdminOverviewService {
  constructor(
    private readonly repository: AdminOverviewRepository,
    private readonly audit: AuditService,
  ) {}

  async stats(): Promise<AdminStatsResponse> {
    const now = Date.now();
    const found = await this.repository.stats({
      day: new Date(now - DAY_MS),
      week: new Date(now - 7 * DAY_MS),
      month: new Date(now - 30 * DAY_MS),
    });
    return {
      workspaces: { total: found.workspaces },
      users: found.users,
      messages: { last24h: found.messages },
      files: { readyBytes: found.readyBytes },
      generatedAt: new Date(now).toISOString(),
    };
  }

  /**
   * One page of users. It shows many people's names and addresses, so every answered page is
   * journaled, an empty one too, in the transaction of the read: no record, no data. The record
   * holds ids (at most one page of them), never the search text or an address (ADR-0007 §6).
   */
  async users(
    query: AdminUsersQuery,
    { userId: adminId, sessionId, request }: Caller,
  ): Promise<AdminUsersResponse> {
    const { rows, total } = await this.repository.transaction(async (tx) => {
      const page = await this.repository.users(tx, query);
      await this.audit.record(tx, {
        actor: { kind: 'user', userId: adminId, sessionId },
        action: 'admin.user.list',
        request,
        meta: {
          userIds: page.rows.map((row) => row.id),
          searched: query.q !== undefined,
          filters: {
            status: query.status,
            emailVerified: query.emailVerified,
            twoFactor: query.twoFactor,
          },
          sort: query.sort,
          offset: query.offset,
          limit: query.limit,
        },
      });
      return page;
    });
    return { items: rows.map(item), total };
  }

  /**
   * One user's card. The read and its audit record share one transaction: no card is shown
   * without its record, and an unknown id writes none.
   */
  async user(
    userId: string,
    { userId: adminId, sessionId, request }: Caller,
  ): Promise<AdminUserDetailsResponse> {
    const found = await this.repository.transaction(async (tx) => {
      const user = await this.repository.user(tx, userId, new Date());
      if (!user) throw apiError(404, 'admin.user_not_found');
      await this.audit.record(tx, {
        actor: { kind: 'user', userId: adminId, sessionId },
        action: 'admin.user.view',
        target: { type: 'user', id: user.id },
        subjectUserId: user.id,
        request,
      });
      return user;
    });
    return userCard(found, sessionId);
  }
}

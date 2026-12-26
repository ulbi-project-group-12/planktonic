import { Injectable } from '@nestjs/common';
import type { AdminUsersQuery } from '@app/contracts';
import { FileStatus, Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { limitedTransaction } from './limited-transaction.repository.js';

/** A card shows the newest sessions and memberships only; no real account comes near these. */
const CARD_SESSIONS_LIMIT = 100;
const CARD_WORKSPACES_LIMIT = 500;

/**
 * How far behind `created_at` a message id may be: the api's clock writes `created_at`, the
 * database's clock the id, and an hour is far more than they can differ.
 */
const CLOCK_MARGIN_MS = 60 * 60 * 1000;

/** The smallest uuidv7 of `moment`: its first 48 bits are the Unix time in milliseconds. */
export function firstUuidV7At(moment: Date): string {
  const hex = moment.getTime().toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-000000000000`;
}

/** A LIKE pattern for "contains `value`", with `%`, `_` and `\` taken literally. */
function containsPattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

export interface AdminUserRow {
  id: string;
  name: string;
  email: string;
  emailVerifiedAt: Date | null;
  deactivatedAt: Date | null;
  totpEnabledAt: Date | null;
  platformRole: 'PLATFORM_ADMIN' | null;
  lastActiveAt: Date | null;
  workspaceCount: number;
}

export interface UserCounters {
  total: number;
  active7d: number;
  active30d: number;
  deactivated: number;
  unverifiedEmail: number;
}

/** The filters of the list and its total, every value a bound parameter. */
function userFilters(query: AdminUsersQuery): Prisma.Sql {
  const filters: Prisma.Sql[] = [Prisma.sql`TRUE`];
  if (query.q !== undefined) {
    const pattern = containsPattern(query.q);
    filters.push(Prisma.sql`(u.name ILIKE ${pattern} OR u.email ILIKE ${pattern})`);
  }
  if (query.status !== undefined) {
    filters.push(
      query.status === 'active'
        ? Prisma.sql`u.deactivated_at IS NULL`
        : Prisma.sql`u.deactivated_at IS NOT NULL`,
    );
  }
  if (query.emailVerified !== undefined) {
    filters.push(
      query.emailVerified
        ? Prisma.sql`u.email_verified_at IS NOT NULL`
        : Prisma.sql`u.email_verified_at IS NULL`,
    );
  }
  if (query.twoFactor !== undefined) {
    filters.push(
      query.twoFactor
        ? Prisma.sql`u.totp_enabled_at IS NOT NULL`
        : Prisma.sql`u.totp_enabled_at IS NULL`,
    );
  }
  return Prisma.join(filters, ' AND ');
}

/** Each order ends in the id (a uuidv7, so id order is registration order): pages stay stable. */
const USER_ORDER: Record<AdminUsersQuery['sort'], Prisma.Sql> = {
  newest: Prisma.sql`u.id DESC`,
  name: Prisma.sql`lower(u.name), u.id`,
  lastActive: Prisma.sql`"lastActiveAt" DESC NULLS LAST, u.id DESC`,
};

/**
 * Reads for the admin overview (UL-564). Columns are named one by one: no whole user or session
 * row leaves here. A session an admin opened as the user (`impersonator_id`) is not the user's
 * activity and is skipped everywhere.
 */
@Injectable()
export class AdminOverviewRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Runs `work` in one transaction with a statement time limit: a read of personal data and its
   * audit record commit together.
   */
  transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return limitedTransaction(this.prisma, work);
  }

  /**
   * The counters, one query after another: all at once would take the whole connection pool on
   * two refreshes. Each has its own transaction, so the time limit is per counter and Prisma's
   * transaction limit does not cover their sum.
   */
  async stats(since: { day: Date; week: Date; month: Date }) {
    // Every user counter in one pass. `active` holds the users seen in the last 30 days.
    const [users] = await this.transaction(
      (tx) => tx.$queryRaw<UserCounters[]>`
      SELECT count(*)::int AS total,
        count(active.seen)::int AS "active30d",
        (count(*) FILTER (WHERE active.seen >= ${since.week}))::int AS "active7d",
        (count(*) FILTER (WHERE u.deactivated_at IS NOT NULL))::int AS deactivated,
        (count(*) FILTER (WHERE u.email_verified_at IS NULL))::int AS "unverifiedEmail"
      FROM users u
      LEFT JOIN (
        SELECT user_id, max(last_used_at) AS seen FROM sessions
        WHERE impersonator_id IS NULL AND last_used_at >= ${since.month}
        GROUP BY user_id
      ) active ON active.user_id = u.id`,
    );
    const workspaces = await this.transaction((tx) => tx.workspace.count());
    // `created_at` has no index. Message ids are uuidv7, so the primary key bounds the scan to
    // the newest rows; `created_at` stays the exact filter.
    const messages = await this.transaction((tx) =>
      tx.message.count({
        where: {
          id: { gte: firstUuidV7At(new Date(since.day.getTime() - CLOCK_MARGIN_MS)) },
          createdAt: { gte: since.day },
          deletedAt: null,
        },
      }),
    );
    // Summed in SQL and read as text: the total of many files does not fit a JS number.
    const [files] = await this.transaction(
      (tx) => tx.$queryRaw<{ bytes: string }[]>`
      SELECT COALESCE(SUM(size), 0)::text AS bytes
      FROM files WHERE status = ${FileStatus.READY}::file_status`,
    );
    return {
      workspaces,
      users: users ?? { total: 0, active7d: 0, active30d: 0, deactivated: 0, unverifiedEmail: 0 },
      messages,
      readyBytes: files?.bytes ?? '0',
    };
  }

  /** One page and the total, on the transaction that also records the page. */
  async users(
    tx: Prisma.TransactionClient,
    query: AdminUsersQuery,
  ): Promise<{ rows: AdminUserRow[]; total: number }> {
    const where = userFilters(query);
    const rows = await tx.$queryRaw<AdminUserRow[]>`
      SELECT u.id, u.name, u.email,
        u.email_verified_at AS "emailVerifiedAt",
        u.deactivated_at AS "deactivatedAt",
        u.totp_enabled_at AS "totpEnabledAt",
        u.platform_role::text AS "platformRole",
        (SELECT max(s.last_used_at) FROM sessions s
          WHERE s.user_id = u.id AND s.impersonator_id IS NULL) AS "lastActiveAt",
        (SELECT count(*)::int FROM workspace_members m
          WHERE m.user_id = u.id) AS "workspaceCount"
      FROM users u
      WHERE ${where}
      ORDER BY ${USER_ORDER[query.sort]}
      LIMIT ${query.limit} OFFSET ${query.offset}`;
    const totals = await tx.$queryRaw<{ total: number }[]>`
      SELECT count(*)::int AS total FROM users u WHERE ${where}`;
    return { rows, total: totals[0]?.total ?? 0 };
  }

  /** One user's card, or null for an unknown id. */
  async user(tx: Prisma.TransactionClient, userId: string, now: Date) {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        emailVerifiedAt: true,
        deactivatedAt: true,
        totpEnabledAt: true,
        platformRole: true,
        tz: true,
        locale: true,
        // Only tells the service whether there is a password; it never leaves it.
        passwordHash: true,
      },
    });
    if (!user) return null;
    const passkeys = await tx.passkey.count({ where: { userId } });
    const providers = await tx.externalAccount.findMany({
      where: { userId },
      select: { provider: true, providerLogin: true },
      orderBy: { provider: 'asc' },
    });
    const workspaceCount = await tx.workspaceMember.count({ where: { userId } });
    const memberships = await tx.workspaceMember.findMany({
      where: { userId },
      select: { role: true, workspace: { select: { id: true, slug: true, name: true } } },
      orderBy: { workspaceId: 'asc' },
      take: CARD_WORKSPACES_LIMIT,
    });
    const activity = await tx.session.aggregate({
      where: { userId, impersonatorId: null },
      _max: { lastUsedAt: true },
    });
    const sessions = await tx.session.findMany({
      where: { userId, impersonatorId: null, revokedAt: null, expiresAt: { gt: now } },
      select: { id: true, createdAt: true, lastUsedAt: true, expiresAt: true },
      orderBy: [{ lastUsedAt: 'desc' }, { id: 'desc' }],
      take: CARD_SESSIONS_LIMIT,
    });
    return {
      ...user,
      lastActiveAt: activity._max.lastUsedAt,
      workspaceCount,
      passkeys,
      providers,
      memberships,
      sessions,
    };
  }
}

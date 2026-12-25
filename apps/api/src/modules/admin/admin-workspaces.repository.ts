import { Injectable } from '@nestjs/common';
import type { AdminWorkspacesQuery } from '@app/contracts';
import { FileStatus, Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { CursorPosition } from './admin-workspaces.cursor.js';
import { limitedTransaction } from './limited-transaction.repository.js';

const CARD_OWNERS_LIMIT = 100;

/** A LIKE pattern for "contains `value`", with `%`, `_` and `\` taken literally. */
function containsPattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

export interface AdminWorkspaceRow {
  id: string;
  name: string;
  slug: string;
  createdAt: Date;
  memberCount: number;
  projectCount: number;
  /** Text: the total of many files does not fit a JS number. */
  fileBytes: string;
}

export interface AdminWorkspaceListRow extends AdminWorkspaceRow {
  /** `lower(name)`: what the list is ordered by under `sort=name`. */
  sortName: string;
}

/** Every workspace with its counts. */
function counted(only: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    SELECT w.id, w.name, w.slug, w.created_at AS "createdAt",
      (SELECT count(*)::int FROM workspace_members m
        WHERE m.workspace_id = w.id) AS "memberCount",
      (SELECT count(*)::int FROM projects p WHERE p.workspace_id = w.id) AS "projectCount"
    FROM workspaces w
    WHERE ${only}`;
}

/**
 * The bytes of the ready files of each row `l`. `files` has no index on the workspace, so they are
 * reached through their upload owner, a channel or a task (CHECK files_one_upload_owner): only the
 * files of these rows are read.
 */
const OWN_BYTES = Prisma.sql`
  CROSS JOIN LATERAL (
    SELECT COALESCE(SUM(owned.size), 0) AS bytes FROM (
      SELECT f.size FROM channels c JOIN files f ON f.channel_id = c.id
        WHERE c.workspace_id = l.id AND f.status = ${FileStatus.READY}::file_status
      UNION ALL
      SELECT f.size FROM projects p
        JOIN tasks t ON t.project_id = p.id
        JOIN files f ON f.task_id = t.id
        WHERE p.workspace_id = l.id AND f.status = ${FileStatus.READY}::file_status
    ) owned
  ) stored`;

/** Every workspace with its bytes, to order them by it: one grouped pass over all files. */
const COUNTED_WITH_BYTES = Prisma.sql`
  SELECT w.*, COALESCE(grouped.bytes, 0) AS bytes
  FROM (${counted(Prisma.sql`TRUE`)}) w
  LEFT JOIN (
    SELECT workspace_id, SUM(size) AS bytes FROM files
    WHERE status = ${FileStatus.READY}::file_status
    GROUP BY workspace_id
  ) grouped ON grouped.workspace_id = w.id`;

/** The order of each sort. */
const ORDERS: Record<AdminWorkspacesQuery['sort'], Prisma.Sql> = {
  newest: Prisma.sql`l.id DESC`,
  name: Prisma.sql`lower(l.name), l.id`,
  members: Prisma.sql`l."memberCount" DESC, l.id DESC`,
  storage: Prisma.sql`l.bytes DESC, l.id DESC`,
};

/** "After the cursor" in the order of its sort: by the values it holds, not by its row's now. */
function after(position: CursorPosition): Prisma.Sql {
  const id = Prisma.sql`${position.id}::uuid`;
  switch (position.sort) {
    case 'newest':
      return Prisma.sql`l.id < ${id}`;
    case 'name':
      return Prisma.sql`(lower(l.name), l.id) > (${position.value}, ${id})`;
    case 'members':
      return Prisma.sql`(l."memberCount", l.id) < (${position.value}::int, ${id})`;
    case 'storage':
      return Prisma.sql`(l.bytes, l.id) < (${position.value}::numeric, ${id})`;
  }
}

/**
 * Reads for the admin's workspaces list and card (UL-564). Counts only: nothing of a channel, a
 * project, a message or a file but its size is selected.
 */
@Injectable()
export class AdminWorkspacesRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Runs `work` in one transaction with a statement time limit: a read of personal data and its
   * audit record commit together.
   */
  transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return limitedTransaction(this.prisma, work);
  }

  /** One row more than the page, to tell whether another page follows. */
  list(
    tx: Prisma.TransactionClient,
    query: AdminWorkspacesQuery,
    position: CursorPosition | undefined,
  ): Promise<AdminWorkspaceListRow[]> {
    const order = ORDERS[query.sort];
    const filters: Prisma.Sql[] = [Prisma.sql`TRUE`];
    if (query.q !== undefined) {
      const pattern = containsPattern(query.q);
      filters.push(Prisma.sql`(l.name ILIKE ${pattern} OR l.slug ILIKE ${pattern})`);
    }
    if (query.createdFrom !== undefined) {
      filters.push(Prisma.sql`l."createdAt" >= ${new Date(query.createdFrom)}`);
    }
    if (query.createdTo !== undefined) {
      filters.push(Prisma.sql`l."createdAt" < ${new Date(query.createdTo)}`);
    }
    if (position !== undefined) filters.push(after(position));
    const where = Prisma.join(filters, ' AND ');
    const limit = query.limit + 1;
    if (query.sort === 'storage') {
      return tx.$queryRaw<AdminWorkspaceListRow[]>`
        WITH listed AS (${COUNTED_WITH_BYTES})
        SELECT l.id, l.name, l.slug, l."createdAt", l."memberCount", l."projectCount",
          l.bytes::text AS "fileBytes", lower(l.name) AS "sortName"
        FROM listed l
        WHERE ${where}
        ORDER BY ${order}
        LIMIT ${limit}`;
    }
    // The other orders do not need the sizes: they are summed for the rows of the page only.
    return tx.$queryRaw<AdminWorkspaceListRow[]>`
      WITH listed AS (${counted(Prisma.sql`TRUE`)}),
      page AS (SELECT l.* FROM listed l WHERE ${where} ORDER BY ${order} LIMIT ${limit})
      SELECT l.id, l.name, l.slug, l."createdAt", l."memberCount", l."projectCount",
        stored.bytes::text AS "fileBytes", lower(l.name) AS "sortName"
      FROM page l ${OWN_BYTES}
      ORDER BY ${order}`;
  }

  /** One workspace with its owners, or null for an unknown id. */
  async card(tx: Prisma.TransactionClient, workspaceId: string) {
    const [row] = await tx.$queryRaw<AdminWorkspaceRow[]>`
      SELECT l.id, l.name, l.slug, l."createdAt", l."memberCount", l."projectCount",
        stored.bytes::text AS "fileBytes"
      FROM (${counted(Prisma.sql`w.id = ${workspaceId}::uuid`)}) l ${OWN_BYTES}`;
    if (!row) return null;
    const owners = await tx.workspaceMember.findMany({
      where: { workspaceId, role: 'OWNER' },
      select: { user: { select: { id: true, name: true, email: true, deactivatedAt: true } } },
      orderBy: { userId: 'asc' },
      take: CARD_OWNERS_LIMIT,
    });
    return { ...row, owners: owners.map((owner) => owner.user) };
  }
}

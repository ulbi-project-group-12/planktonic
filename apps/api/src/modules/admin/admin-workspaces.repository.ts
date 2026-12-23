import { Injectable } from '@nestjs/common';
import type { AdminWorkspacesQuery } from '@app/contracts';
import { FileStatus, Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/** Below Prisma's own 5 s transaction limit: Postgres stops the query before the client gives up. */
const STATEMENT_TIMEOUT_MS = 4000;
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

/**
 * Every workspace with its counts. `files` has no index on the workspace, so the sizes come from
 * one grouped pass over it, not one per workspace.
 */
function counted(only: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    SELECT w.id, w.name, w.slug, w.created_at AS "createdAt",
      (SELECT count(*)::int FROM workspace_members m
        WHERE m.workspace_id = w.id) AS "memberCount",
      (SELECT count(*)::int FROM projects p WHERE p.workspace_id = w.id) AS "projectCount",
      COALESCE(stored.bytes, 0) AS bytes
    FROM workspaces w
    LEFT JOIN (
      SELECT workspace_id, SUM(size) AS bytes FROM files
      WHERE status = ${FileStatus.READY}::file_status
      GROUP BY workspace_id
    ) stored ON stored.workspace_id = w.id
    WHERE ${only}`;
}

/** The order of each sort, and the condition "after the cursor row" in that order. */
const SORTS: Record<
  AdminWorkspacesQuery['sort'],
  { order: Prisma.Sql; after: (cursor: string) => Prisma.Sql }
> = {
  newest: {
    order: Prisma.sql`l.id DESC`,
    after: (cursor) => Prisma.sql`l.id < ${cursor}::uuid`,
  },
  name: {
    order: Prisma.sql`lower(l.name), l.id`,
    after: (cursor) => Prisma.sql`(lower(l.name), l.id) >
      (SELECT lower(c.name), c.id FROM listed c WHERE c.id = ${cursor}::uuid)`,
  },
  members: {
    order: Prisma.sql`l."memberCount" DESC, l.id DESC`,
    after: (cursor) => Prisma.sql`(l."memberCount", l.id) <
      (SELECT c."memberCount", c.id FROM listed c WHERE c.id = ${cursor}::uuid)`,
  },
  storage: {
    order: Prisma.sql`l.bytes DESC, l.id DESC`,
    after: (cursor) => Prisma.sql`(l.bytes, l.id) <
      (SELECT c.bytes, c.id FROM listed c WHERE c.id = ${cursor}::uuid)`,
  },
};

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
    return this.prisma.$transaction(async (tx) => {
      // set_config(..., true) is SET LOCAL with a bind parameter, as in prisma.health.ts.
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`;
      return work(tx);
    });
  }

  async exists(tx: Prisma.TransactionClient, workspaceId: string): Promise<boolean> {
    return (await tx.workspace.count({ where: { id: workspaceId } })) > 0;
  }

  /** One row more than the page, to tell whether another page follows. */
  list(tx: Prisma.TransactionClient, query: AdminWorkspacesQuery): Promise<AdminWorkspaceRow[]> {
    const sort = SORTS[query.sort];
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
    if (query.cursor !== undefined) filters.push(sort.after(query.cursor));
    return tx.$queryRaw<AdminWorkspaceRow[]>`
      WITH listed AS (${counted(Prisma.sql`TRUE`)})
      SELECT l.id, l.name, l.slug, l."createdAt", l."memberCount", l."projectCount",
        l.bytes::text AS "fileBytes"
      FROM listed l
      WHERE ${Prisma.join(filters, ' AND ')}
      ORDER BY ${sort.order}
      LIMIT ${query.limit + 1}`;
  }

  /** One workspace with its owners, or null for an unknown id. */
  async card(tx: Prisma.TransactionClient, workspaceId: string) {
    const [row] = await tx.$queryRaw<AdminWorkspaceRow[]>`
      SELECT c.id, c.name, c.slug, c."createdAt", c."memberCount", c."projectCount",
        c.bytes::text AS "fileBytes"
      FROM (${counted(Prisma.sql`w.id = ${workspaceId}::uuid`)}) c`;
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

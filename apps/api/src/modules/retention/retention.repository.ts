import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { firstUuidV7At } from '../../core/prisma/uuid-v7.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { RetentionTable } from './retention.policy.js';

/**
 * The ids of at most `limit` rows of each table that nobody needs since `before`, locked. SKIP LOCKED
 * leaves a row that a request or another sweep holds to the next run, so the sweep never waits for one.
 */
export const oldRowsQuery: Record<
  Exclude<RetentionTable, 'github_deliveries'>,
  (before: Date, limit: number) => Prisma.Sql
> = {
  // The id is a uuidv7 of the database, so the primary key bounds the scan and there is no index on
  // `created_at`; that column stays the exact filter.
  notifications: (before, limit) => Prisma.sql`
    SELECT n.id FROM notifications n
    WHERE n.id < ${firstUuidV7At(before)}::uuid AND n.created_at < ${before}
    ORDER BY n.id LIMIT ${limit} FOR UPDATE SKIP LOCKED`,

  // An ended session is still read in three places, and stays while one of them needs it:
  // - an open support sign-in: without the row the reaper would record that the user ended it;
  // - the last session of a person is when they were last active (AdminOverviewRepository);
  // - a push subscription without a session is skipped because a web session of its time has ended
  //   (PushSubscriptionsRepository.listForUser): without that session a signed-out browser would get
  //   notifications again.
  sessions: (before, limit) => Prisma.sql`
    SELECT s.id FROM sessions s
    WHERE (s.revoked_at < ${before} OR s.expires_at < ${before})
      AND NOT EXISTS (
        SELECT 1 FROM impersonations i
        WHERE i.ended_at IS NULL AND (i.session_id = s.id OR i.parent_session_id = s.id))
      AND (s.impersonator_id IS NOT NULL OR (
        EXISTS (
          SELECT 1 FROM sessions later
          WHERE later.user_id = s.user_id AND later.impersonator_id IS NULL
            AND (later.last_used_at, later.id) > (s.last_used_at, s.id))
        AND NOT EXISTS (
          SELECT 1 FROM push_subscriptions p
          WHERE p.user_id = s.user_id AND p.session_id IS NULL)))
    ORDER BY s.id LIMIT ${limit} FOR UPDATE OF s SKIP LOCKED`,

  ai_requests: (before, limit) => Prisma.sql`
    SELECT r.id FROM ai_requests r
    WHERE r.status IN ('DONE', 'ERROR', 'CANCELLED')
      AND coalesce(r.finished_at, r.created_at) < ${before}
    ORDER BY r.id LIMIT ${limit} FOR UPDATE SKIP LOCKED`,

  // `processed_at` is NULL until the relay has queued the job, so a waiting event of any age, also of a
  // type this release does not know, is never picked. The relay locks only such rows: the two never
  // want the same one. As for notifications, the id (a uuidv7) bounds the scan by the primary key, and
  // no index on `processed_at` is needed. `processed_at` is when the relay's transaction began, so the
  // time in the id can be moments later than it: such a row goes a run later, never too early.
  outbox: (before, limit) => Prisma.sql`
    SELECT o.id FROM outbox o
    WHERE o.id < ${firstUuidV7At(before)}::uuid AND o.processed_at < ${before}
    ORDER BY o.id LIMIT ${limit} FOR UPDATE SKIP LOCKED`,
};

/**
 * The results of one commit's checks are read together (`storedResultsQuery`), so they go in one
 * statement or not at all: without an old failure a kept pass makes the commit look green, and that is
 * then saved in the pull request.
 *
 * - `picked`: up to `limit` old deliveries. A result waits while any result of its commit is not old.
 * - `grouped`: every result of the commits among them, so a statement can delete more than `limit`.
 * - `locked`: those of them that are ours to delete now. One that a request holds is skipped. One that
 *   was changed and committed before the lock is checked again as it is now: reopened, it drops out;
 *   still old, it is deleted. While one is missing here, its whole commit stays until the next run.
 *
 * A result stored while the statement runs is as one that comes after it: it stands alone. The
 * conditions on the commit are those of `github_deliveries_check_suite_commit_idx`.
 */
function deleteDeliveries(before: Date, limit: number): Prisma.Sql {
  return Prisma.sql`
    WITH picked AS MATERIALIZED (
      SELECT d.delivery_id AS id,
        CASE WHEN d.event = 'check_suite' AND d.action = 'completed'
          THEN d.payload #>> '{check_suite,head_sha}' END AS sha
      FROM github_deliveries d
      WHERE d.status <> 'PENDING' AND d.processed_at < ${before}
        AND NOT EXISTS (
          SELECT 1 FROM github_deliveries other
          WHERE other.event = 'check_suite' AND other.action = 'completed'
            AND other.payload #>> '{check_suite,head_sha}' =
              CASE WHEN d.event = 'check_suite' AND d.action = 'completed'
                THEN d.payload #>> '{check_suite,head_sha}' END
            AND (other.status <> 'PENDING' AND other.processed_at < ${before}) IS NOT TRUE)
      LIMIT ${limit} FOR UPDATE OF d SKIP LOCKED
    ), grouped AS MATERIALIZED (
      SELECT g.delivery_id AS id, g.payload #>> '{check_suite,head_sha}' AS sha
      FROM github_deliveries g
      WHERE g.event = 'check_suite' AND g.action = 'completed'
        AND g.payload #>> '{check_suite,head_sha}' IN (SELECT p.sha FROM picked p)
    ), locked AS MATERIALIZED (
      SELECT d.delivery_id AS id FROM github_deliveries d
      WHERE d.delivery_id IN (SELECT g.id FROM grouped g)
        AND d.status <> 'PENDING' AND d.processed_at < ${before}
      FOR UPDATE OF d SKIP LOCKED
    ), waiting AS MATERIALIZED (
      SELECT g.sha FROM grouped g
      WHERE NOT EXISTS (SELECT 1 FROM locked l WHERE l.id = g.id)
    ), old AS MATERIALIZED (
      SELECT p.id FROM picked p WHERE p.sha IS NULL
      UNION ALL
      SELECT g.id FROM grouped g
      WHERE NOT EXISTS (SELECT 1 FROM waiting w WHERE w.sha = g.sha)
    )
    DELETE FROM github_deliveries t USING old WHERE t.delivery_id = old.id`;
}

/**
 * Deletes at most `limit` old rows (of deliveries, more: see `deleteDeliveries`). MATERIALIZED: the rows
 * are picked once, whatever plan the join gets, so the limit holds.
 */
export function deleteOldQuery(table: RetentionTable, before: Date, limit: number): Prisma.Sql {
  if (table === 'github_deliveries') return deleteDeliveries(before, limit);
  return Prisma.sql`
    WITH old AS MATERIALIZED (${oldRowsQuery[table](before, limit)})
    DELETE FROM ${Prisma.raw(table)} t USING old WHERE t.id = old.id`;
}

/** Deletes old service rows (UL-910). What counts as old is in `retention.policy.ts`. */
@Injectable()
export class RetentionRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The database's clock: it wrote most of the times the rows are compared by. */
  async now(): Promise<Date> {
    const [{ now }] = await this.prisma.$queryRaw<[{ now: Date }]>`SELECT now() AS now`;
    return now;
  }

  /** One batch, in a short transaction of its own; how many rows it deleted. */
  deleteOld(table: RetentionTable, before: Date, limit: number): Promise<number> {
    return this.prisma.$executeRaw(deleteOldQuery(table, before, limit));
  }
}

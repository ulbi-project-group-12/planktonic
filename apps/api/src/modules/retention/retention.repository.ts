import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { firstUuidV7At } from '../../core/prisma/uuid-v7.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { RetentionTable } from './retention.policy.js';

/**
 * The ids of at most `limit` rows of each table that nobody needs since `before`, locked. SKIP LOCKED
 * leaves a row that a request or another sweep holds to the next run, so the sweep never waits for one.
 */
export const oldRowsQuery: Record<RetentionTable, (before: Date, limit: number) => Prisma.Sql> = {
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

  // The results of one commit's checks are read together (`storedResultsQuery`), so they go together:
  // an old failure stays while a newer pass is kept, or the commit would look green. The conditions
  // on `other` are those of `github_deliveries_check_suite_commit_idx`.
  github_deliveries: (before, limit) => Prisma.sql`
    SELECT d.delivery_id AS id FROM github_deliveries d
    WHERE d.status <> 'PENDING' AND d.processed_at < ${before}
      AND (d.event <> 'check_suite' OR NOT EXISTS (
        SELECT 1 FROM github_deliveries other
        WHERE other.event = 'check_suite' AND other.action = 'completed'
          AND other.payload #>> '{check_suite,head_sha}' = d.payload #>> '{check_suite,head_sha}'
          AND (other.status = 'PENDING' OR other.processed_at >= ${before})))
    LIMIT ${limit} FOR UPDATE OF d SKIP LOCKED`,
};

const KEY: Record<RetentionTable, Prisma.Sql> = {
  notifications: Prisma.sql`id`,
  sessions: Prisma.sql`id`,
  ai_requests: Prisma.sql`id`,
  github_deliveries: Prisma.sql`delivery_id`,
};

/** Deletes old service rows (UL-910). What counts as old is in `retention.policy.ts`. */
@Injectable()
export class RetentionRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The database's clock: it wrote most of the times the rows are compared by. */
  async now(): Promise<Date> {
    const [{ now }] = await this.prisma.$queryRaw<[{ now: Date }]>`SELECT now() AS now`;
    return now;
  }

  /**
   * Deletes at most `limit` old rows in one short transaction and returns how many. MATERIALIZED: the
   * rows are picked once, whatever plan the join gets, so the limit holds.
   */
  deleteOld(table: RetentionTable, before: Date, limit: number): Promise<number> {
    return this.prisma.$executeRaw`
      WITH old AS MATERIALIZED (${oldRowsQuery[table](before, limit)})
      DELETE FROM ${Prisma.raw(table)} t USING old WHERE t.${KEY[table]} = old.id`;
  }
}

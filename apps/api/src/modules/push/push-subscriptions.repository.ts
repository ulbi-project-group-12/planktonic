import { Injectable } from '@nestjs/common';
import type { PushSubscriptionRequest } from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';
import { mayTakePushAddress } from './push-address.repository.js';

export interface StoredPushSubscription {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/**
 * The most browsers one user keeps subscribed. Each push fans out to all of them, so the oldest
 * are dropped past this; real people have a handful of devices.
 */
export const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 20;

/**
 * How long a row without a session (saved before UL-810) is kept after its browser last sent it.
 * The first release that binds rows to sessions gives browsers 90 days to come back and bind
 * theirs; the oldest rows are from 2026-12-11, so 180 days hold that promise for a release up to
 * 2027-03-11.
 */
export const KEEP_UNBOUND_SUBSCRIPTION_MS = 180 * 24 * 60 * 60 * 1000;

@Injectable()
export class PushSubscriptionsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Saves this browser's subscription for the session; `false` when the session has ended (or is
   * not the user's) by the time of the write. The endpoint identifies the browser: a second call
   * from it (new keys after a resubscribe, a new sign-in, or another user on a shared computer)
   * updates the row instead of adding one, so a browser never gets one notification twice.
   *
   * A request that arrives late from an older sign-in changes nothing while the newer one that
   * holds the endpoint is live (`mayTakePushAddress`). That is `true` as well: the browser is
   * subscribed, and the 401 for `false` would make it refresh its session for nothing.
   *
   * The session row is locked as in PushDevicesRepository.register: a concurrent revoke waits and
   * then drops the row through the push_subscriptions_drop_on_session_revoke trigger, and a revoke
   * that committed first leaves nothing to insert. The user row is locked before it, in the order
   * of the transactions that end sessions (password reset, two-factor): the insert's foreign key
   * needs that lock, and taking it after the session would deadlock with them. Both locks are
   * taken before the insert, so its expiry check runs after the wait for them.
   */
  async upsert(
    userId: string,
    sessionId: string,
    { endpoint, keys }: PushSubscriptionRequest,
    userAgent: string | null,
  ): Promise<boolean> {
    const now = new Date();
    const outcome = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${userId}::uuid FOR KEY SHARE`;
      await tx.$queryRaw`SELECT 1 FROM sessions WHERE id = ${sessionId}::uuid FOR NO KEY UPDATE`;
      const count = await tx.$executeRaw`
        INSERT INTO push_subscriptions
          (user_id, session_id, endpoint, p256dh, auth, user_agent, created_at, updated_at)
        SELECT s.user_id, s.id, ${endpoint}, ${keys.p256dh}, ${keys.auth}, ${userAgent}, ${now}, ${now}
        FROM sessions s
        WHERE s.id = ${sessionId}::uuid AND s.user_id = ${userId}::uuid
          AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
        ON CONFLICT (endpoint) DO UPDATE SET
          user_id = EXCLUDED.user_id,
          session_id = EXCLUDED.session_id,
          p256dh = EXCLUDED.p256dh,
          auth = EXCLUDED.auth,
          user_agent = EXCLUDED.user_agent,
          updated_at = EXCLUDED.updated_at
        WHERE push_subscriptions.session_id IS NULL
          OR ${mayTakePushAddress(Prisma.sql`push_subscriptions.session_id`, sessionId)}`;
      if (count > 0) return 'saved';
      // Nothing written: a newer sign-in holds the endpoint, or this session is over.
      const live = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM sessions
        WHERE id = ${sessionId}::uuid AND user_id = ${userId}::uuid
          AND revoked_at IS NULL AND expires_at > clock_timestamp()`;
      return live.length > 0 ? 'held' : 'ended';
    });
    if (outcome !== 'saved') return outcome === 'held';
    // An expired session fires no trigger, and nothing is sent to its row any more.
    await this.deleteUnlocked(Prisma.sql`p.user_id = ${userId}::uuid AND EXISTS (
      SELECT 1 FROM sessions s WHERE s.id = p.session_id AND s.expires_at <= ${now})`);
    // Rows of ended sessions do not count: one skipped above would push a working browser out.
    await this.deleteUnlocked(Prisma.sql`p.id IN (
      SELECT own.id FROM push_subscriptions own
      LEFT JOIN sessions s ON s.id = own.session_id
      WHERE own.user_id = ${userId}::uuid
        AND (own.session_id IS NULL OR (s.revoked_at IS NULL AND s.expires_at > ${now}))
      ORDER BY own.updated_at DESC, own.id DESC
      OFFSET ${MAX_PUSH_SUBSCRIPTIONS_PER_USER})`);
    return true;
  }

  /** Deletes the user's own subscription for `endpoint`; someone else's row is left alone. */
  async deleteOwn(userId: string, endpoint: string): Promise<void> {
    await this.prisma.pushSubscription.deleteMany({ where: { userId, endpoint } });
  }

  /**
   * The browsers a push to this user may go to: those whose session is live right now. Read it
   * when sending, never when queueing.
   *
   * A row without a session (saved before UL-810) does not say which session saved it, only that
   * the session was live at `updated_at`. While none of the user's web sessions of that time has
   * ended, that one is still live too and the row is used; once any has ended, the row may be the
   * signed-out browser's and is skipped until that browser opens the app and binds it. The minute
   * on both sides covers clock differences between the writers of the compared times.
   */
  listForUser(userId: string): Promise<StoredPushSubscription[]> {
    return this.prisma.$queryRaw<StoredPushSubscription[]>`
      SELECT p.id, p.endpoint, p.p256dh, p.auth
      FROM push_subscriptions p
      JOIN users u ON u.id = p.user_id AND u.deactivated_at IS NULL
      WHERE p.user_id = ${userId}::uuid
        AND CASE WHEN p.session_id IS NOT NULL THEN EXISTS (
          SELECT 1 FROM sessions s
          WHERE s.id = p.session_id AND s.user_id = p.user_id
            AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
        ) ELSE NOT EXISTS (
          SELECT 1 FROM sessions s
          WHERE s.user_id = p.user_id AND s.client = 'WEB' AND s.impersonator_id IS NULL
            AND s.created_at <= p.updated_at + interval '1 minute'
            AND LEAST(s.revoked_at, s.expires_at) > p.updated_at - interval '1 minute'
            AND (s.revoked_at IS NOT NULL OR s.expires_at <= clock_timestamp())
        ) END
      ORDER BY p.created_at`;
  }

  /**
   * Deletes rows without a session last sent before `before`, at most `limit` a call, and returns
   * how many. Such a browser gets push again once the person opens the app in it.
   */
  deleteUnbound(before: Date, limit: number): Promise<number> {
    return this.deleteUnlocked(
      Prisma.sql`p.session_id IS NULL AND p.updated_at < ${before.toISOString()}::timestamptz`,
      Prisma.sql`LIMIT ${limit}`,
    );
  }

  /**
   * Returns how many were deleted: a row somebody else is changing is left (`deleteUnlocked`). If
   * that was a dead subscription, the next push to it gets the same 404 or 410 and deletes it.
   */
  async deleteByIds(ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    return this.deleteUnlocked(Prisma.sql`p.id = ANY(${ids}::uuid[])`);
  }

  /**
   * Deletes the matching rows nobody else is changing right now. A revoke of several sessions
   * deletes their rows too, in the order of the sessions, so waiting for a row while holding
   * another could deadlock with it and fail the revoke. A skipped row is either going away with
   * its session or being saved again; the next cleanup takes whatever is left.
   */
  private async deleteUnlocked(condition: Prisma.Sql, limit = Prisma.empty): Promise<number> {
    return this.prisma.$executeRaw`
      DELETE FROM push_subscriptions WHERE id IN (
        SELECT p.id FROM push_subscriptions p WHERE ${condition} ${limit} FOR UPDATE SKIP LOCKED
      )`;
  }
}

import { Prisma } from '../../generated/prisma/client.js';

/**
 * Whether a push address (a device token, a browser endpoint) that is already stored may move to
 * the session `sessionId`: the condition of `ON CONFLICT … DO UPDATE … WHERE`. `held` is the
 * session column of the stored row.
 *
 * It moves unless a newer sign-in that is still live holds it: a registration sent before that
 * sign-in may arrive after it, and would send the previous person's notifications to a phone or a
 * browser that is somebody else's by now (UL-1090). The order of sign-ins is `created_at`, which a
 * refresh never changes.
 *
 * Postgres locks the stored row first and evaluates this on its latest committed version (Read
 * Committed), but reads `sessions` in the statement's own snapshot, without a lock on the other
 * session. So a session missing from the snapshot signed in while the statement waited: it is the
 * newer one, and the address stays. The expiry is compared with the start of the statement, the
 * time of that snapshot: a refresh during the wait would not be seen. A revoke during the wait
 * deletes the row (the triggers on `sessions`), and the statement then inserts its own.
 */
export function mayTakePushAddress(held: Prisma.Sql, sessionId: string): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM sessions holder JOIN sessions sender ON sender.id = ${sessionId}::uuid
    WHERE holder.id = ${held}
      AND (holder.revoked_at IS NOT NULL
        OR holder.expires_at <= statement_timestamp()
        OR (holder.created_at, holder.id) <= (sender.created_at, sender.id)))`;
}

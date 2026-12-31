import { Injectable } from '@nestjs/common';
import type { Locale } from '@app/contracts';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { withDeadlockRetry } from '../../../core/prisma/deadlock.js';
import { Prisma } from '../../../generated/prisma/client.js';
import type { SessionClient } from './session-client.js';
import { lockExternalAccountUserProvider } from '../external-account-lock.repository.js';

/**
 * Ends the calls of the sessions just revoked, in the same transaction and as its last locks
 * (`VoiceRevocationService.recordSessions`, UL-1098). Not called when nothing was revoked.
 */
export type EndSessionCalls = (
  tx: Prisma.TransactionClient,
  sessionIds: string[],
) => Promise<void> | undefined;

/**
 * The limit of a transaction that ends sessions and their calls (Prisma's default is 5 s). It locks the
 * voice states of all the person's channels one after another, and the voice worker, which runs three
 * jobs at a time, may hold each for about 7 s while LiveKit is slow. This covers all three in a row.
 */
export const REVOKE_TIMEOUT_MS = 30_000;

/** The join row as postgres returns it, before camelCase mapping. */
interface ActiveSessionJoinRow {
  id: string;
  user_id: string;
  browser: string | null;
  os: string | null;
  refresh_token_hash: string | null;
  previous_refresh_token_hash: string | null;
  refresh_rotated_at: Date | null;
  client: SessionClient;
  created_at: Date;
  last_used_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  u_id: string;
  u_name: string;
  u_email: string;
  u_tz: string;
  u_locale: string | null;
  u_password_hash: string;
  u_email_verified_at: Date | null;
  u_deactivated_at: Date | null;
  impersonator_id: string | null;
  parent_session_id: string | null;
  i_id: string | null;
  impersonation_live: boolean;
  impersonation_ends_at: Date;
}

/** The session of the consistency join, its owner nested as prisma's `include` would shape it. */
export interface ActiveSessionWithUser {
  id: string;
  userId: string;
  browser: string | null;
  os: string | null;
  refreshTokenHash: string | null;
  previousRefreshTokenHash: string | null;
  refreshRotatedAt: Date | null;
  client: SessionClient;
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  /**
   * An impersonation session (UL-550): the admin, the admin's own session, the `impersonations`
   * row, and whether everything it hangs on still holds (ADR-0007 §7.9).
   * Absent or null for an ordinary session.
   */
  impersonation?: {
    id: string | null;
    adminUserId: string;
    parentSessionId: string | null;
    live: boolean;
    /** The earliest end of the session, the admin's own session and their Admin Mode (UL-894). */
    endsAt: Date;
  } | null;
  user: {
    id: string;
    name: string;
    email: string;
    tz: string;
    locale: string | null;
    passwordHash: string;
    emailVerifiedAt: Date | null;
    deactivatedAt: Date | null;
  };
}

export interface CreateSessionData {
  id: string;
  userId: string;
  browser: string | null;
  os: string | null;
  refreshTokenHash: string;
  expiresAt: Date;
  /** Omitted: the web (the column's default). */
  client?: SessionClient;
}

/** A verified passkey sign-in to record with its session (createIfPasskeyRecorded). */
export interface PasskeyUse {
  passkeyId: string;
  /** The signature counter the verification read. */
  verifiedCounter: bigint;
  newCounter: bigint;
  backedUp: boolean;
}

@Injectable()
export class SessionRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Inserts a session. With `fillLocale`, an account without a saved language (created before
   * UL-451) gets it in the same transaction: a sign-in whose session is not written saves nothing.
   */
  async create(data: CreateSessionData, fillLocale?: Locale) {
    if (!fillLocale) return this.prisma.session.create({ data });
    const [, session] = await this.prisma.$transaction([
      this.prisma.user.updateMany({
        where: { id: data.userId, locale: null },
        data: { locale: fillLocale },
      }),
      this.prisma.session.create({ data }),
    ]);
    return session;
  }

  /**
   * Inserts a session only while the account is active, read under the user-row lock: a
   * deactivation that commits between the caller's check and this insert leaves no session row.
   * Returns false, and writes nothing, for a deactivated or missing account.
   */
  async createIfUserActive(data: CreateSessionData, fillLocale?: Locale): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM users
        WHERE id = ${data.userId}::uuid AND deactivated_at IS NULL FOR UPDATE`;
      if (!user) return false;
      if (fillLocale) {
        await tx.user.updateMany({
          where: { id: data.userId, locale: null },
          data: { locale: fillLocale },
        });
      }
      await tx.session.create({ data });
      return true;
    });
  }

  /**
   * Inserts a password login's session only if the account still has the password hash and the
   * two-factor state that were verified, read under the user-row lock. The first email-link sign-in
   * into a never-confirmed account (claimEmailOwnership) replaces the hash and revokes every session
   * under the same lock, so a login that verified the old password just before that sign-in cannot
   * add a session the sweep never saw. The two-factor check closes the narrower race where a
   * password-only login started before setup and wrote its session just after it.
   * `verifiedTwoFactorGeneration` is null for a password-only login (2FA must still be off) or the
   * generation of the enabled setting whose factor was verified: a login that checked setting A
   * is refused if A was disabled and a new setting B enabled meanwhile (each step bumps the
   * generation), while re-encrypting A under a new key (UL-482) keeps it and refuses nothing. Confirming from the registration letter
   * keeps the hash and the two-factor state, so it never refuses a login.
   * Returns false, and writes nothing, when either value changed meanwhile.
   */
  async createIfPasswordUnchanged(
    data: CreateSessionData,
    verifiedPasswordHash: string,
    fillLocale: Locale | undefined,
    verifiedTwoFactorGeneration: number | null,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<
        {
          password_hash: string;
          totp_enabled_at: Date | null;
          totp_generation: number;
        }[]
      >`
        SELECT password_hash, totp_enabled_at, totp_generation FROM users
        WHERE id = ${data.userId}::uuid AND deactivated_at IS NULL FOR UPDATE`;
      if (user?.password_hash !== verifiedPasswordHash) return false;
      if (verifiedTwoFactorGeneration === null) {
        if (user.totp_enabled_at !== null) return false;
      } else if (
        user.totp_enabled_at === null ||
        user.totp_generation !== verifiedTwoFactorGeneration
      ) {
        return false;
      }
      if (fillLocale) {
        await tx.user.updateMany({
          where: { id: data.userId, locale: null },
          data: { locale: fillLocale },
        });
      }
      await tx.session.create({ data });
      return true;
    });
  }

  /**
   * Inserts an email-link sign-in's second-factor session only while the exact enabled setting
   * whose factor was verified is still enabled, read under the user-row lock. Unlike a password
   * login there is no verified password hash to bind to: possession of the mailbox was the first
   * factor, and the generation check is what prevents a concurrent disable/re-enable race from
   * turning a factor verified for the old setting into a session under the new one. It compares the
   * setting's generation, not its ciphertext, so a re-encryption (UL-482) refuses nothing.
   *
   * The login challenge is spent in the same transaction. A password reset deletes unfinished
   * challenges under the same lock, so it is ordered either before (no challenge, nothing is
   * written) or after (the session exists, and the reset revokes it) (UL-811).
   */
  async createIfTwoFactorUnchanged(
    data: CreateSessionData,
    challengeId: string,
    fillLocale: Locale | undefined,
    verifiedTwoFactorGeneration: number,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<
        { totp_enabled_at: Date | null; totp_generation: number }[]
      >`
        SELECT totp_enabled_at, totp_generation FROM users
        WHERE id = ${data.userId}::uuid AND deactivated_at IS NULL FOR UPDATE`;
      if (!user) return false;
      if (user.totp_enabled_at === null || user.totp_generation !== verifiedTwoFactorGeneration) {
        return false;
      }
      const { count } = await tx.twoFactorLoginChallenge.deleteMany({
        where: {
          id: challengeId,
          userId: data.userId,
          consumedAt: null,
          expiresAt: { gt: new Date() },
        },
      });
      if (count !== 1) return false;
      if (fillLocale) {
        await tx.user.updateMany({
          where: { id: data.userId, locale: null },
          data: { locale: fillLocale },
        });
      }
      await tx.session.create({ data });
      return true;
    });
  }

  /**
   * Inserts a passkey sign-in's session in the same transaction that records the passkey's use
   * (UL-530). The use is bound to the counter the verification read and to the passkey still
   * belonging to this active user, and the UPDATE holds the passkey row lock until the session is
   * written: a removal is ordered either before (no row, nothing is written) or after (the session
   * exists, so revoking the other sessions afterwards reaches it). Of two parallel sign-ins with one
   * counter value only one is recorded. Returns false, and writes nothing, otherwise.
   */
  async createIfPasskeyRecorded(
    data: CreateSessionData,
    use: PasskeyUse,
    fillLocale?: Locale,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM users
        WHERE id = ${data.userId}::uuid AND deactivated_at IS NULL FOR UPDATE`;
      if (!user) return false;
      const { count } = await tx.passkey.updateMany({
        where: { id: use.passkeyId, userId: data.userId, counter: use.verifiedCounter },
        data: { counter: use.newCounter, backedUp: use.backedUp, lastUsedAt: new Date() },
      });
      if (count !== 1) return false;
      if (fillLocale) {
        await tx.user.updateMany({
          where: { id: data.userId, locale: null },
          data: { locale: fillLocale },
        });
      }
      await tx.session.create({ data });
      return true;
    });
  }

  /**
   * Inserts an OAuth sign-in's session only while the external-account link that authorized the
   * ticket still belongs to the same active user. The external-account row is locked in the same
   * transaction, so a concurrent unlink is ordered either before this insert (the row is gone and
   * nothing is written) or after it (the sign-in genuinely won the race).
   */
  async createIfExternalAccountCurrent(
    data: CreateSessionData,
    provider: string,
    link: { id: string; providerAccountId: string },
    fillLocale?: Locale,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await lockExternalAccountUserProvider(tx, data.userId, provider);
      const [user] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM users
        WHERE id = ${data.userId}::uuid AND deactivated_at IS NULL
        FOR UPDATE`;
      if (!user) return false;
      const [current] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM external_accounts
        WHERE id = ${link.id}::uuid
          AND user_id = ${data.userId}::uuid
          AND provider = ${provider}
          AND provider_account_id = ${link.providerAccountId}
        FOR UPDATE`;
      if (!current) return false;
      if (fillLocale) {
        await tx.user.updateMany({
          where: { id: data.userId, locale: null },
          data: { locale: fillLocale },
        });
      }
      await tx.session.create({ data });
      return true;
    });
  }

  findActiveById(id: string) {
    return this.prisma.session.findFirst({
      where: {
        id,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
    });
  }

  /**
   * The session and its owner in one statement, hence in one database snapshot. The verifier
   * needs the pair to be consistent: the first email-link sign-in into a never-confirmed account
   * verifies the address and revokes the earlier sessions in a single transaction, so "session active, address verified" never exists in the
   * database — but the separate queries of a prisma `include` could still assemble it, the
   * session from before the proof and the profile from after it, and admit the revoked session.
   */
  async findActiveByIdWithUser(id: string): Promise<ActiveSessionWithUser | null> {
    const rows = await this.prisma.$queryRaw<ActiveSessionJoinRow[]>`
      SELECT s.id, s.user_id, s.browser, s.os, s.refresh_token_hash,
             s.previous_refresh_token_hash, s.refresh_rotated_at, s.client,
             s.created_at, s.last_used_at, s.expires_at, s.revoked_at,
             u.id AS u_id, u.name AS u_name, u.email AS u_email, u.tz AS u_tz, u.locale AS u_locale,
             u.password_hash AS u_password_hash,
             u.email_verified_at AS u_email_verified_at, u.deactivated_at AS u_deactivated_at,
             s.impersonator_id, s.parent_session_id, i.id AS i_id,
             -- ADR-0007 §7.9: an impersonation session lives only while its row is open, the
             -- admin's own session is alive and in Admin Mode, and the admin still holds the role.
             (s.impersonator_id IS NULL OR (
               i.id IS NOT NULL AND i.ended_at IS NULL
               AND p.revoked_at IS NULL AND p.expires_at > clock_timestamp()
               AND p.admin_mode_until > clock_timestamp()
               AND a.deactivated_at IS NULL AND a.platform_role IS NOT NULL
             )) AS impersonation_live,
             LEAST(s.expires_at, p.expires_at, p.admin_mode_until) AS impersonation_ends_at
      FROM sessions s JOIN users u ON u.id = s.user_id
      LEFT JOIN impersonations i ON i.session_id = s.id
      LEFT JOIN sessions p ON p.id = s.parent_session_id
      LEFT JOIN users a ON a.id = s.impersonator_id
      WHERE s.id = ${id}::uuid AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()`;
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      browser: row.browser,
      os: row.os,
      refreshTokenHash: row.refresh_token_hash,
      previousRefreshTokenHash: row.previous_refresh_token_hash,
      refreshRotatedAt: row.refresh_rotated_at,
      client: row.client,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
      impersonation: row.impersonator_id
        ? {
            id: row.i_id,
            adminUserId: row.impersonator_id,
            parentSessionId: row.parent_session_id,
            live: row.impersonation_live,
            endsAt: row.impersonation_ends_at,
          }
        : null,
      user: {
        id: row.u_id,
        name: row.u_name,
        email: row.u_email,
        tz: row.u_tz,
        locale: row.u_locale,
        passwordHash: row.u_password_hash,
        emailVerifiedAt: row.u_email_verified_at,
        deactivatedAt: row.u_deactivated_at,
      },
    };
  }

  findActiveByUserId(userId: string) {
    return this.prisma.session.findMany({
      where: {
        userId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { lastUsedAt: 'desc' },
      select: {
        id: true,
        browser: true,
        os: true,
        createdAt: true,
        lastUsedAt: true,
      },
    });
  }

  /**
   * Revokes the live sessions of the user that match `where`, and ends their calls (UL-1098), in one
   * transaction. The user's row is locked first, as in a ban: signing a voice token share-locks it,
   * so a token signed before is ended here and a request that waited finds its session gone. `NO
   * KEY`: a row that merely references the user does not wait.
   */
  private revokeLocked(
    userId: string,
    where: Prisma.SessionWhereInput,
    now: Date,
    endCalls: EndSessionCalls,
  ): Promise<string[]> {
    return withDeadlockRetry(() =>
      this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 AS locked FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
          const ended = await tx.session.updateManyAndReturn({
            where: { ...where, userId, revokedAt: null },
            data: { revokedAt: now },
            select: { id: true },
          });
          const ids = ended.map((session) => session.id);
          if (ids.length > 0) await endCalls(tx, ids);
          return ids;
        },
        { timeout: REVOKE_TIMEOUT_MS },
      ),
    );
  }

  /**
   * Revokes every active session of the user except `keepSessionId` in one statement and returns
   * the ids it ended: a session ended concurrently (or already expired) is not counted.
   */
  revokeOtherOwned(
    userId: string,
    keepSessionId: string,
    now: Date,
    endCalls: EndSessionCalls,
  ): Promise<string[]> {
    return this.revokeLocked(
      userId,
      { id: { not: keepSessionId }, expiresAt: { gt: now } },
      now,
      endCalls,
    );
  }

  /**
   * Ids of the user's sessions other than `keepSessionId` that are revoked but not yet expired: the
   * ones whose sockets may still be open if an earlier revoke died before it disconnected them.
   */
  async findRevokedUnexpiredOwnedIds(
    userId: string,
    keepSessionId: string,
    now: Date,
  ): Promise<string[]> {
    const rows = await this.prisma.session.findMany({
      where: {
        userId,
        id: { not: keepSessionId },
        revokedAt: { not: null },
        expiresAt: { gt: now },
      },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  /**
   * Replaces the current refresh token `oldHash` with `newHash` under the row lock, so
   * of two requests with the same token only one wins. The replaced token and the time are kept
   * for the native apps' retry window (`rotateWithinGrace`).
   *
   * `expiresAt` is the end of the new token and becomes the end of the session (UL-874), later or
   * earlier than the old one. Only a live session matches, so a revoked or expired one never
   * comes back, also when it ends while this call waits for the row (`updateLocked`).
   */
  async rotateRefreshToken(
    id: string,
    oldHash: string,
    newHash: string,
    now: Date,
    expiresAt: Date,
  ): Promise<boolean> {
    return this.updateLocked(
      id,
      Prisma.sql`
        UPDATE sessions
        SET refresh_token_hash = ${newHash}, previous_refresh_token_hash = ${oldHash},
            refresh_rotated_at = ${now}, last_used_at = ${now}, expires_at = ${expiresAt}
        WHERE id = ${id}::uuid AND revoked_at IS NULL AND expires_at > clock_timestamp()
          AND refresh_token_hash = ${oldHash}`,
    );
  }

  /**
   * The retry window of a native session (UL-492): the token the last rotation replaced is
   * accepted once, while that rotation is newer than `graceStart`, and the current token is
   * replaced again, and the session's end moves with it. The exchange clears the replaced token, so a second retry with it is reuse. The token the lost response carried stops working, so if it was really
   * received (two refreshes in flight), presenting it later ends the session as reuse. The window
   * stays anchored to the first rotation: repeating the old token never extends it. Web sessions
   * never match.
   */
  async rotateWithinGrace(
    id: string,
    previousHash: string,
    newHash: string,
    now: Date,
    graceStart: Date,
    expiresAt: Date,
  ): Promise<boolean> {
    return this.updateLocked(
      id,
      Prisma.sql`
        UPDATE sessions
        SET refresh_token_hash = ${newHash}, previous_refresh_token_hash = NULL,
            last_used_at = ${now}, expires_at = ${expiresAt}
        WHERE id = ${id}::uuid AND revoked_at IS NULL AND expires_at > clock_timestamp()
          AND client <> 'WEB'
          AND previous_refresh_token_hash = ${previousHash}
          AND refresh_rotated_at >= ${graceStart}`,
    );
  }

  /**
   * Runs `update` under the session's row lock; whether it changed the row. The lock is a statement
   * of its own: Postgres evaluates a WHERE again after a wait only when the row was changed, so an
   * UPDATE that merely queued behind a lock (a push registration takes one) would keep the expiry
   * check from before the wait and revive a session that ended during it. Expiry is read on the
   * database clock, as in `findActiveByIdWithUser`, not on the api's.
   */
  private async updateLocked(id: string, update: Prisma.Sql): Promise<boolean> {
    const [, count] = await this.prisma.$transaction([
      this.prisma.$queryRaw`SELECT 1 FROM sessions WHERE id = ${id}::uuid FOR NO KEY UPDATE`,
      this.prisma.$executeRaw(update),
    ]);
    return count > 0;
  }

  /** Whether the session belongs to this user and has been revoked. */
  async isRevokedOwned(id: string, userId: string): Promise<boolean> {
    const session = await this.prisma.session.findFirst({
      where: { id, userId, revokedAt: { not: null } },
      select: { id: true },
    });
    return session !== null;
  }

  /** Whether the session exists and belongs to this user, revoked or not. */
  async isOwned(id: string, userId: string): Promise<boolean> {
    const session = await this.prisma.session.findFirst({
      where: { id, userId },
      select: { id: true },
    });
    return session !== null;
  }

  /** Ends the session only when it belongs to this user. Ending an ended session changes nothing. */
  async revokeOwned(
    id: string,
    userId: string,
    now: Date,
    endCalls: EndSessionCalls,
  ): Promise<{ count: number }> {
    const ended = await this.revokeLocked(userId, { id }, now, endCalls);
    return { count: ended.length };
  }
}

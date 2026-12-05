import { Injectable } from '@nestjs/common';
import type { Locale } from '@app/contracts';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { UNUSABLE_PASSWORD_HASH } from '../email-ownership.js';
import { lockExternalAccountUserProvider } from '../external-account-lock.repository.js';

export const GITHUB_PROVIDER = 'github';

export interface ExternalAccountRow {
  id: string;
  userId: string;
  providerLogin: string;
  email: string | null;
  createdAt: Date;
}

export interface LinkWithUser extends ExternalAccountRow {
  user: { id: string; deactivatedAt: Date | null };
}

export type LinkOutcome =
  { outcome: 'created' | 'exists'; row: ExternalAccountRow } | { outcome: 'taken' };

/** The provider account was linked to somebody else concurrently with a new-user sign-in. */
export class GithubAccountTakenError extends Error {}

export type AutoLinkOutcome =
  | { outcome: 'created' | 'exists'; row: ExternalAccountRow }
  | { outcome: 'taken' | 'tombstoned' | 'already-linked' };

/**
 * The identity matrix's data side. The two unique constraints of `external_accounts`
 * (provider + account id, user + provider) are what make concurrent flows safe; every write
 * here is shaped so a race degrades to a clean outcome instead of a 500.
 *
 * All mutations of one user's provider link take the same transaction-scoped advisory lock.
 * That is what makes unlinking and automatic linking mutually ordered: either the auto-link
 * commits first and the unlink removes it, or the unlink commits first and its tombstone stops
 * the auto-link. Collisions in the int32 hash only cost extra serialization, never correctness.
 */
@Injectable()
export class GithubOAuthRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The link for this provider account, if any — regardless of whom it belongs to. */
  findLink(providerAccountId: string): Promise<ExternalAccountRow | null> {
    return this.prisma.externalAccount.findFirst({
      where: { provider: GITHUB_PROVIDER, providerAccountId },
      select: { id: true, userId: true, providerLogin: true, email: true, createdAt: true },
    });
  }

  /** The link plus the owner's activity flag: a deactivated account must not sign in. */
  findLinkWithUser(providerAccountId: string): Promise<LinkWithUser | null> {
    return this.prisma.externalAccount.findFirst({
      where: { provider: GITHUB_PROVIDER, providerAccountId },
      select: {
        id: true,
        userId: true,
        providerLogin: true,
        email: true,
        createdAt: true,
        user: { select: { id: true, deactivatedAt: true } },
      },
    });
  }

  /** The active account with this address, with its confirmation flag — the linking rule's input. */
  async findActiveUserByEmail(
    email: string,
  ): Promise<{ id: string; emailVerifiedAt: Date | null } | null> {
    const [user] = await this.prisma.$queryRaw<{ id: string; emailVerifiedAt: Date | null }[]>`
      SELECT id, email_verified_at AS "emailVerifiedAt" FROM users
      WHERE lower(email) = lower(${email}) AND deactivated_at IS NULL`;
    return user ?? null;
  }

  /** The account only while it is active — the completion-time revalidation after a ticket. */
  async findActiveUserById(userId: string): Promise<{ id: string } | null> {
    return this.prisma.user.findFirst({
      where: { id: userId, deactivatedAt: null },
      select: { id: true },
    });
  }

  /**
   * A new account from a GitHub sign-in, with its link, in one transaction: the address is as
   * verified as GitHub proved it (`emailVerifiedAt` set, UL-160), and the password is the
   * unusable `!` of a passwordless account — the person can still add one in the settings.
   * `null` when the address is taken by an account this query cannot see (a deactivated one:
   * the active-lookup above found nothing, yet the insert conflicts).
   */
  async createUserWithLink(input: {
    name: string;
    email: string;
    locale: Locale;
    providerAccountId: string;
    providerLogin: string;
  }): Promise<{ id: string } | null> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const [user] = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO users (name, email, password_hash, locale, email_verified_at)
          VALUES (${input.name}, ${input.email}, ${UNUSABLE_PASSWORD_HASH}, ${input.locale}, now())
          ON CONFLICT (lower(email)) DO NOTHING
          RETURNING id`;
        if (!user) return null;
        await tx.externalAccount.create({
          data: {
            userId: user.id,
            provider: GITHUB_PROVIDER,
            providerAccountId: input.providerAccountId,
            providerLogin: input.providerLogin,
            email: input.email,
          },
        });
        return user;
      });
    } catch (error) {
      // The user insert already tolerates an email conflict, so the unique race that can escape
      // is someone else's link of this provider account. The transaction has rolled back above;
      // translate the database detail into the service layer's domain outcome.
      if (isUniqueViolation(error)) throw new GithubAccountTakenError();
      throw error;
    }
  }

  /**
   * The automatic sign-in link: insert-only, never a replacement. If this user already has a
   * GitHub link, that deliberate link wins and the sign-in must not rewrite it. The tombstone
   * check happens under the same advisory lock as unlinking, so an unlink is a real revocation
   * rather than a race-dependent hint. This path never lifts a tombstone.
   */
  async autoLinkIfAbsent(
    userId: string,
    providerAccountId: string,
    providerLogin: string,
    email: string | null,
  ): Promise<AutoLinkOutcome> {
    return this.prisma.$transaction(async (tx) => {
      await lockExternalAccountUserProvider(tx, userId, GITHUB_PROVIDER);
      const current = await tx.externalAccount.findFirst({
        where: { userId, provider: GITHUB_PROVIDER },
        select: {
          id: true,
          userId: true,
          providerAccountId: true,
          providerLogin: true,
          email: true,
          createdAt: true,
        },
      });
      // The incoming identity's revocation wins even when the user already linked a different
      // GitHub account: replacing A with B must not make A usable for sign-in again merely
      // because B exists. The tombstone is checked under the same advisory lock either way.
      const tombstone = await tx.externalAccountTombstone.findFirst({
        where: { userId, provider: GITHUB_PROVIDER, providerAccountId },
        select: { userId: true },
      });
      if (tombstone) return { outcome: 'tombstoned' };

      if (current) {
        return current.providerAccountId === providerAccountId
          ? { outcome: 'exists', row: externalAccountRow(current) }
          : { outcome: 'already-linked' };
      }

      const inserted = await insertLink(tx, userId, providerAccountId, providerLogin, email);
      if (inserted) return { outcome: 'created', row: inserted };

      const existing = await tx.externalAccount.findFirst({
        where: { provider: GITHUB_PROVIDER, providerAccountId },
        select: { id: true, userId: true, providerLogin: true, email: true, createdAt: true },
      });
      if (existing) {
        return existing.userId === userId
          ? { outcome: 'exists', row: existing }
          : { outcome: 'taken' };
      }

      // The user/provider conflict cannot happen under the advisory lock unless a writer bypassed
      // this repository. Failing closed is safer than guessing which row won that external race.
      return { outcome: 'already-linked' };
    });
  }

  /**
   * The deliberate settings confirmation. Outcomes, all race-shaped:
   * - `created` — the link did not exist; any previous link of the user for this provider (a
   *   different GitHub account) is replaced in the same transaction;
   * - `exists` — this account is already linked to this user: a repeated confirmation is a no-op;
   * - `taken` — this account belongs to another user, and nothing was written.
   * Only this deliberate path lifts the tombstone of the newly linked account.
   */
  async upsertLink(
    userId: string,
    providerAccountId: string,
    providerLogin: string,
    email: string | null,
  ): Promise<LinkOutcome> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockExternalAccountUserProvider(tx, userId, GITHUB_PROVIDER);
        const inserted = await insertLink(tx, userId, providerAccountId, providerLogin, email);
        if (inserted) {
          await liftTombstone(tx, userId, providerAccountId);
          return { outcome: 'created', row: inserted };
        }

        const existing = await tx.externalAccount.findFirst({
          where: { provider: GITHUB_PROVIDER, providerAccountId },
          select: { id: true, userId: true, providerLogin: true, email: true, createdAt: true },
        });
        if (existing) {
          return existing.userId === userId
            ? { outcome: 'exists', row: existing }
            : { outcome: 'taken' };
        }

        // Nothing holds this provider account, so the conflict was (user_id, provider): the user
        // deliberately switches from another GitHub account. Tombstone exactly the row this
        // transaction deleted — not a row that happened to be visible before the delete.
        const removed = await deleteUserLinksReturning(tx, userId);
        for (const row of removed) {
          await upsertTombstone(tx, userId, row.providerAccountId);
        }
        const replaced = await insertLink(tx, userId, providerAccountId, providerLogin, email);
        if (!replaced) {
          // A race with another user for this provider account: throwing rolls the delete back —
          // the answer "taken" must not cost the user their old link.
          throw new ReplacementConflictError();
        }
        await liftTombstone(tx, userId, providerAccountId);
        return { outcome: 'created', row: replaced };
      });
    } catch (error) {
      if (error instanceof ReplacementConflictError) return { outcome: 'taken' };
      throw error;
    }
  }

  /** The revocation marker of an unlinked account: must this GitHub identity not auto-sign-in. */
  async findTombstone(userId: string, providerAccountId: string): Promise<boolean> {
    const row = await this.prisma.externalAccountTombstone.findFirst({
      where: { userId, provider: GITHUB_PROVIDER, providerAccountId },
      select: { userId: true },
    });
    return row !== null;
  }

  /** Every linked account of the user, newest first — the settings screen's list. */
  async listLinks(userId: string): Promise<ExternalAccountRow[]> {
    return this.prisma.externalAccount.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { id: true, userId: true, providerLogin: true, email: true, createdAt: true },
    });
  }

  /**
   * Removes the user's link for the provider; false when there was none. The unlink is a
   * revocation, so the exact removed account is tombstoned in the same transaction: the
   * verified-email auto-link must not silently restore it at the next GitHub sign-in.
   */
  async deleteLink(userId: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await lockExternalAccountUserProvider(tx, userId, GITHUB_PROVIDER);
      const removed = await deleteUserLinksReturning(tx, userId);
      if (removed.length === 0) return false;
      for (const row of removed) {
        await upsertTombstone(tx, userId, row.providerAccountId);
      }
      return true;
    });
  }
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/** Marker for the replacement race inside upsertLink: thrown to force the rollback. */
class ReplacementConflictError extends Error {}

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

/** The revocation is idempotent: unlinking twice, or a replacement over a tombstone, changes nothing. */
async function upsertTombstone(tx: Tx, userId: string, providerAccountId: string): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO external_account_tombstones (user_id, provider, provider_account_id)
    VALUES (${userId}::uuid, ${GITHUB_PROVIDER}, ${providerAccountId})
    ON CONFLICT DO NOTHING`;
}

/** A deliberate re-link is the only operation that lifts the revocation of this account. */
async function liftTombstone(tx: Tx, userId: string, providerAccountId: string): Promise<void> {
  await tx.externalAccountTombstone.deleteMany({
    where: { userId, provider: GITHUB_PROVIDER, providerAccountId },
  });
}

/** DELETE with the identity of the row it really removed; deleteMany cannot provide that. */
async function deleteUserLinksReturning(
  tx: Tx,
  userId: string,
): Promise<{ providerAccountId: string }[]> {
  return tx.$queryRaw<{ providerAccountId: string }[]>`
    DELETE FROM external_accounts
    WHERE user_id = ${userId}::uuid AND provider = ${GITHUB_PROVIDER}
    RETURNING provider_account_id AS "providerAccountId"`;
}

/** INSERT that swallows either unique conflict; the caller inspects what happened. */
async function insertLink(
  tx: Tx,
  userId: string,
  providerAccountId: string,
  providerLogin: string,
  email: string | null,
): Promise<ExternalAccountRow | null> {
  const [row] = await tx.$queryRaw<ExternalAccountRow[]>`
    INSERT INTO external_accounts (user_id, provider, provider_account_id, provider_login, email)
    VALUES (${userId}::uuid, ${GITHUB_PROVIDER}, ${providerAccountId}, ${providerLogin}, ${email})
    ON CONFLICT DO NOTHING
    RETURNING id, user_id AS "userId", provider_login AS "providerLogin", email, created_at AS "createdAt"`;
  return row ?? null;
}

/** Strips the extra providerAccountId field of the current-row lookup to the public row shape. */
function externalAccountRow(
  row: ExternalAccountRow & { providerAccountId: string },
): ExternalAccountRow {
  return {
    id: row.id,
    userId: row.userId,
    providerLogin: row.providerLogin,
    email: row.email,
    createdAt: row.createdAt,
  };
}

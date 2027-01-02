import { Injectable } from '@nestjs/common';
import type { Locale } from '@app/contracts';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { UNUSABLE_PASSWORD_HASH } from '../email-ownership.js';
import { lockExternalAccountUserProvider } from '../external-account-lock.repository.js';
import {
  type AcceptedVersions,
  insertRegistrationConsent,
} from '../registration-consent.repository.js';
import type { RegistrationPermit } from '../registration-policy.js';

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

/**
 * The user's link state a native completion expects to find unchanged. The tombstone time is part
 * of it because linking and then unlinking the same account leaves `linkId` null again; only the
 * new tombstone proves the change. The time is an ISO string because the snapshot travels as JSON.
 */
export interface ExternalAccountLinkSnapshot {
  linkId: string | null;
  tombstoneCreatedAt: string | null;
}

export type LinkOutcome =
  | { outcome: 'created' | 'exists'; row: ExternalAccountRow }
  | { outcome: 'taken' }
  | { outcome: 'inactive' };

export type LinkOutcomeWithSnapshot = LinkOutcome | { outcome: 'changed' };

/** The provider account was linked to somebody else concurrently with a new-user sign-in. */
export class ExternalAccountTakenError extends Error {}

/** The name the GitHub flow has always used for ExternalAccountTakenError. */
export const GithubAccountTakenError = ExternalAccountTakenError;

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
export class ExternalAccountRepository {
  constructor(
    protected readonly prisma: PrismaService,
    /** The `provider` column every query of this repository is scoped to (`github`, `google`). */
    readonly provider: string,
  ) {}

  /** The link for this provider account, if any — regardless of whom it belongs to. */
  findLink(providerAccountId: string): Promise<ExternalAccountRow | null> {
    return this.prisma.externalAccount.findFirst({
      where: { provider: this.provider, providerAccountId },
      select: { id: true, userId: true, providerLogin: true, email: true, createdAt: true },
    });
  }

  /** The link plus the owner's activity flag: a deactivated account must not sign in. */
  findLinkWithUser(providerAccountId: string): Promise<LinkWithUser | null> {
    return this.prisma.externalAccount.findFirst({
      where: { provider: this.provider, providerAccountId },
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

  /** The user's current link row id and newest tombstone time for this provider, as one snapshot. */
  findLinkSnapshot(userId: string): Promise<ExternalAccountLinkSnapshot> {
    return readLinkSnapshot(this.prisma, this.provider, userId);
  }

  /**
   * The active accounts holding any of these addresses (case-insensitively), with their
   * confirmation flags — the linking rule's input. Every verified deliverable GitHub address is
   * looked up, not only the primary one: the local account may use a secondary GitHub address,
   * and missing it would create a duplicate account. Several rows mean several local accounts.
   */
  async findActiveUsersByEmails(
    emails: readonly string[],
  ): Promise<{ id: string; email: string; emailVerifiedAt: Date | null }[]> {
    if (emails.length === 0) return [];
    const lowered = emails.map((email) => email.toLowerCase());
    return this.prisma.$queryRaw<{ id: string; email: string; emailVerifiedAt: Date | null }[]>`
      SELECT id, email, email_verified_at AS "emailVerifiedAt" FROM users
      WHERE lower(email) = ANY(${lowered}::text[]) AND deactivated_at IS NULL
      ORDER BY id`;
  }

  /** Whether any account, a deactivated one included, holds this address. */
  async isEmailTaken(email: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM users WHERE lower(email) = lower(${email}) LIMIT 1`;
    return rows.length > 0;
  }

  /** The account only while it is active — the completion-time revalidation after a ticket. */
  async findActiveUserById(userId: string): Promise<{ id: string } | null> {
    return this.prisma.user.findFirst({
      where: { id: userId, deactivatedAt: null },
      select: { id: true },
    });
  }

  /**
   * Whether an active account has two-factor authentication on (UL-526): an external sign-in
   * then ends in the same second-factor challenge as a password. Null for an inactive account.
   */
  async findSignInState(userId: string): Promise<{ totpEnabled: boolean } | null> {
    const row = await this.prisma.user.findFirst({
      where: { id: userId, deactivatedAt: null },
      select: { totpEnabledAt: true },
    });
    return row ? { totpEnabled: row.totpEnabledAt !== null } : null;
  }

  /**
   * A new account from a GitHub sign-in, with its link, in one transaction: the address is as
   * verified as GitHub proved it (`emailVerifiedAt` set, UL-160), and the password is the
   * unusable `!` of a passwordless account — the person can still add one in the settings.
   * `null` when the address is taken by an account this query cannot see (a deactivated one:
   * the active-lookup above found nothing, yet the insert conflicts).
   * The consent (UL-759) is stored only here, for the account this call inserts: a sign-in that
   * finds an account, or loses the race for one, writes none.
   */
  async createUserWithLink(input: {
    name: string;
    /** Names the address of the account, the one the registration settings allowed (UL-962). */
    permit: RegistrationPermit;
    locale: Locale;
    providerAccountId: string;
    providerLogin: string;
    consent?: AcceptedVersions;
  }): Promise<{ id: string; linkId: string } | null> {
    const { email } = input.permit;
    try {
      return await this.prisma.$transaction(async (tx) => {
        await input.permit.confirm(tx);
        const [user] = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO users (name, email, password_hash, locale, email_verified_at)
          VALUES (${input.name}, ${email}, ${UNUSABLE_PASSWORD_HASH}, ${input.locale}, now())
          ON CONFLICT (lower(email)) DO NOTHING
          RETURNING id`;
        if (!user) return null;
        const link = await tx.externalAccount.create({
          data: {
            userId: user.id,
            provider: this.provider,
            providerAccountId: input.providerAccountId,
            providerLogin: input.providerLogin,
            email,
          },
          select: { id: true },
        });
        if (input.consent) {
          await insertRegistrationConsent(
            tx,
            user.id,
            input.consent,
            'REGISTER_EXTERNAL',
            input.locale,
          );
        }
        return { id: user.id, linkId: link.id };
      });
    } catch (error) {
      // The user insert already tolerates an email conflict, so the unique race that can escape
      // is someone else's link of this provider account. The transaction has rolled back above;
      // translate the database detail into the service layer's domain outcome.
      if (isUniqueViolation(error)) throw new ExternalAccountTakenError();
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
      await lockExternalAccountUserProvider(tx, userId, this.provider);
      const current = await tx.externalAccount.findFirst({
        where: { userId, provider: this.provider },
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
        where: { userId, provider: this.provider, providerAccountId },
        select: { userId: true },
      });
      if (tombstone) return { outcome: 'tombstoned' };

      if (current) {
        return current.providerAccountId === providerAccountId
          ? { outcome: 'exists', row: externalAccountRow(current) }
          : { outcome: 'already-linked' };
      }

      const inserted = await insertLink(
        tx,
        this.provider,
        userId,
        providerAccountId,
        providerLogin,
        email,
      );
      if (inserted) return { outcome: 'created', row: inserted };

      const existing = await tx.externalAccount.findFirst({
        where: { provider: this.provider, providerAccountId },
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
   * - `taken` — this account belongs to another user, and nothing was written;
   * - `inactive` — the user was deactivated or removed, and nothing was written;
   * - `changed` — only with an expected snapshot: the user's link state moved after that snapshot,
   *   and nothing was written. If the move already linked this very provider account, the answer is
   *   `exists` instead: the completion's goal is already the database state.
   * Only this deliberate path lifts the tombstone of the newly linked account.
   */
  async upsertLink(
    userId: string,
    providerAccountId: string,
    providerLogin: string,
    email: string | null,
  ): Promise<LinkOutcome>;
  async upsertLink(
    userId: string,
    providerAccountId: string,
    providerLogin: string,
    email: string | null,
    expectedSnapshot: ExternalAccountLinkSnapshot,
  ): Promise<LinkOutcomeWithSnapshot>;
  async upsertLink(
    userId: string,
    providerAccountId: string,
    providerLogin: string,
    email: string | null,
    expectedSnapshot?: ExternalAccountLinkSnapshot,
  ): Promise<LinkOutcomeWithSnapshot> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockExternalAccountUserProvider(tx, userId, this.provider);
        // deleteLink takes the same advisory lock before its user-row lock, so this FOR SHARE
        // keeps one lock order: a deactivation either commits first or waits for the link write.
        const [activeUser] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM users WHERE id = ${userId}::uuid AND deactivated_at IS NULL FOR SHARE`;
        if (!activeUser) return { outcome: 'inactive' };

        if (expectedSnapshot) {
          const currentSnapshot = await readLinkSnapshot(tx, this.provider, userId);
          if (!sameLinkSnapshot(expectedSnapshot, currentSnapshot)) {
            const current = await tx.externalAccount.findFirst({
              where: { userId, provider: this.provider },
              select: {
                id: true,
                userId: true,
                providerAccountId: true,
                providerLogin: true,
                email: true,
                createdAt: true,
              },
            });
            if (current?.providerAccountId === providerAccountId) {
              return { outcome: 'exists', row: externalAccountRow(current) };
            }
            return { outcome: 'changed' };
          }
        }

        const inserted = await insertLink(
          tx,
          this.provider,
          userId,
          providerAccountId,
          providerLogin,
          email,
        );
        if (inserted) {
          await liftTombstone(tx, this.provider, userId, providerAccountId);
          return { outcome: 'created', row: inserted };
        }

        const existing = await tx.externalAccount.findFirst({
          where: { provider: this.provider, providerAccountId },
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
        const removed = await deleteUserLinksReturning(tx, this.provider, userId);
        for (const row of removed) {
          await upsertTombstone(tx, this.provider, userId, row.providerAccountId);
        }
        const replaced = await insertLink(
          tx,
          this.provider,
          userId,
          providerAccountId,
          providerLogin,
          email,
        );
        if (!replaced) {
          // A race with another user for this provider account: throwing rolls the delete back —
          // the answer "taken" must not cost the user their old link.
          throw new ReplacementConflictError();
        }
        await liftTombstone(tx, this.provider, userId, providerAccountId);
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
      where: { userId, provider: this.provider, providerAccountId },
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
   * Removes the user's link for the provider. The unlink is a revocation, so the exact removed
   * account is tombstoned in the same transaction: the verified-email auto-link must not silently
   * restore it at the next GitHub sign-in.
   *
   * Without email-link sign-in (mail disabled on this deployment) an account with no usable
   * password would have no way back in, so the unlink is refused instead (`locked-out`). The
   * password is read under the user row's lock, after the same advisory lock the session insert
   * of an OAuth sign-in takes (same order, no deadlock), so a concurrent first email-link proof —
   * which resets the password under that row lock — cannot slip between the check and the delete.
   */
  async deleteLink(
    userId: string,
    options: { mailSignInAvailable: boolean },
  ): Promise<'deleted' | 'not-linked' | 'locked-out'> {
    return this.prisma.$transaction(async (tx) => {
      await lockExternalAccountUserProvider(tx, userId, this.provider);
      const current = await tx.externalAccount.findFirst({
        where: { userId, provider: this.provider },
        select: { id: true },
      });
      if (!current) return 'not-linked';
      if (!options.mailSignInAvailable) {
        const [user] = await tx.$queryRaw<{ passwordHash: string }[]>`
          SELECT password_hash AS "passwordHash" FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
        if (!user || !hasUsablePassword(user.passwordHash)) return 'locked-out';
      }
      const removed = await deleteUserLinksReturning(tx, this.provider, userId);
      if (removed.length === 0) return 'not-linked';
      for (const row of removed) {
        await upsertTombstone(tx, this.provider, userId, row.providerAccountId);
      }
      return 'deleted';
    });
  }
}

/** GitHub's links (UL-160). */
@Injectable()
export class GithubOAuthRepository extends ExternalAccountRepository {
  constructor(prisma: PrismaService) {
    super(prisma, GITHUB_PROVIDER);
  }
}

/** Login accepts only Argon2id hashes; anything else (`!` of a passwordless account) never matches. */
function hasUsablePassword(passwordHash: string): boolean {
  return passwordHash.startsWith('$argon2id$');
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/** Marker for the replacement race inside upsertLink: thrown to force the rollback. */
class ReplacementConflictError extends Error {}

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

interface RawReader {
  $queryRaw: <T = unknown>(query: TemplateStringsArray, ...values: unknown[]) => Promise<T>;
}

interface LinkSnapshotRow {
  linkId: string | null;
  tombstoneCreatedAt: Date | null;
}

/**
 * The pair in one SELECT, hence in one database snapshot: two reads could otherwise straddle a
 * replacement and invent a state that never committed.
 */
async function readLinkSnapshot(
  reader: RawReader,
  provider: string,
  userId: string,
): Promise<ExternalAccountLinkSnapshot> {
  const [row] = await reader.$queryRaw<LinkSnapshotRow[]>`
    SELECT
      (SELECT id::text FROM external_accounts
       WHERE user_id = ${userId}::uuid AND provider = ${provider}) AS "linkId",
      (SELECT MAX(created_at) FROM external_account_tombstones
       WHERE user_id = ${userId}::uuid AND provider = ${provider}) AS "tombstoneCreatedAt"`;
  return {
    linkId: row?.linkId ?? null,
    tombstoneCreatedAt: row?.tombstoneCreatedAt?.toISOString() ?? null,
  };
}

function sameLinkSnapshot(
  left: ExternalAccountLinkSnapshot,
  right: ExternalAccountLinkSnapshot,
): boolean {
  return left.linkId === right.linkId && left.tombstoneCreatedAt === right.tombstoneCreatedAt;
}

/**
 * The revocation is idempotent: unlinking twice, or a replacement over a tombstone, changes nothing.
 * The callers hold the user/provider advisory lock, and the time is always later than every other
 * tombstone of the pair. The column default, now(), is the transaction's start: a transaction that
 * waited for the lock could write a time older than the newest one, and readLinkSnapshot would miss
 * the revocation.
 */
async function upsertTombstone(
  tx: Tx,
  provider: string,
  userId: string,
  providerAccountId: string,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO external_account_tombstones (user_id, provider, provider_account_id, created_at)
    SELECT ${userId}::uuid, ${provider}::text, ${providerAccountId}::text,
      GREATEST(clock_timestamp(), MAX(created_at) + interval '1 millisecond')
    FROM external_account_tombstones
    WHERE user_id = ${userId}::uuid AND provider = ${provider}
    ON CONFLICT DO NOTHING`;
}

/** A deliberate re-link is the only operation that lifts the revocation of this account. */
async function liftTombstone(
  tx: Tx,
  provider: string,
  userId: string,
  providerAccountId: string,
): Promise<void> {
  await tx.externalAccountTombstone.deleteMany({
    where: { userId, provider: provider, providerAccountId },
  });
}

/** DELETE with the identity of the row it really removed; deleteMany cannot provide that. */
async function deleteUserLinksReturning(
  tx: Tx,
  provider: string,
  userId: string,
): Promise<{ providerAccountId: string }[]> {
  return tx.$queryRaw<{ providerAccountId: string }[]>`
    DELETE FROM external_accounts
    WHERE user_id = ${userId}::uuid AND provider = ${provider}
    RETURNING provider_account_id AS "providerAccountId"`;
}

/** INSERT that swallows either unique conflict; the caller inspects what happened. */
async function insertLink(
  tx: Tx,
  provider: string,
  userId: string,
  providerAccountId: string,
  providerLogin: string,
  email: string | null,
): Promise<ExternalAccountRow | null> {
  const [row] = await tx.$queryRaw<ExternalAccountRow[]>`
    INSERT INTO external_accounts (user_id, provider, provider_account_id, provider_login, email)
    VALUES (${userId}::uuid, ${provider}, ${providerAccountId}, ${providerLogin}, ${email})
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

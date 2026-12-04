import { Injectable } from '@nestjs/common';
import type { Locale } from '@app/contracts';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { UNUSABLE_PASSWORD_HASH } from '../email-ownership.js';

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

/**
 * The identity matrix's data side. The two unique constraints of `external_accounts`
 * (provider + account id, user + provider) are what make concurrent flows safe; every write
 * here is shaped so a race degrades to a clean outcome instead of a 500.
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
    return this.prisma.$transaction(async (tx) => {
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
  }

  /**
   * Attaches a provider account to a user. Outcomes, all race-shaped:
   * - `created` — the link did not exist; any previous link of the user for this provider (a
   *   different GitHub account) is replaced in the same transaction;
   * - `exists` — this account is already linked to this user: a repeated confirmation is a no-op;
   * - `taken` — this account belongs to another user, and nothing was written.
   */
  async upsertLink(
    userId: string,
    providerAccountId: string,
    providerLogin: string,
    email: string | null,
  ): Promise<LinkOutcome> {
    return this.prisma.$transaction(async (tx) => {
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

      // Nothing holds this account, so the conflict was (user_id, provider): the user is
      // switching from another GitHub account. Replace it — they proved this session and the
      // new account, and the settings screen offers unlinking anyway.
      await tx.externalAccount.deleteMany({ where: { userId, provider: GITHUB_PROVIDER } });
      const replaced = await insertLink(tx, userId, providerAccountId, providerLogin, email);
      // A once-in-a-career race (the account was linked elsewhere mid-transaction) is reported
      // as taken: safe, and a retry gives a clean answer.
      return replaced ? { outcome: 'created', row: replaced } : { outcome: 'taken' };
    });
  }

  /** Every linked account of the user, newest first — the settings screen's list. */
  async listLinks(userId: string): Promise<ExternalAccountRow[]> {
    return this.prisma.externalAccount.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { id: true, userId: true, providerLogin: true, email: true, createdAt: true },
    });
  }

  /** Removes the user's link for the provider; false when there was none. */
  async deleteLink(userId: string): Promise<boolean> {
    const { count } = await this.prisma.externalAccount.deleteMany({
      where: { userId, provider: GITHUB_PROVIDER },
    });
    return count > 0;
  }
}

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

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

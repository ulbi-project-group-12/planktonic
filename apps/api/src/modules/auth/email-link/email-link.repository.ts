import { Injectable } from '@nestjs/common';
import type { Locale } from '@app/contracts';
import { Prisma } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { claimEmailOwnership } from '../email-ownership.js';
import { KEEP_EXPIRED_LINK_MS } from '../expired-links/expired-links.policy.js';
import type { CreateSessionData } from '../session/session.repository.js';
import type { LoginChallengeInsert } from '../two-factor/login-challenge.js';
import { insertLoginChallenge } from '../two-factor/two-factor.repository.js';

export interface NewSignInLink {
  id: string;
  userId: string;
  tokenHash: string;
  codeHash: string;
  nextPath: string | null;
  requestIp: string | null;
  requestUserAgent: string | null;
  expiresAt: Date;
}

export type SpendAccess = 'session' | 'two_factor_challenge';

export type CodeOutcome =
  | { outcome: 'used'; linkId: string; nextPath: string | null; access: SpendAccess }
  | { outcome: 'wrong' | 'locked'; linkId: string }
  | { outcome: 'none' };

/** A spent link: where the person wanted to go after signing in, and what the proof produced. */
export interface SpentLink {
  nextPath: string | null;
  access: SpendAccess;
}

export interface ActiveUser {
  id: string;
  email: string;
  locale: Locale | null;
}

export interface LiveSignInLink {
  id: string;
  userId: string;
  codeHash: string;
}

// Spending a link. The expiry is compared with the database clock at the moment of the UPDATE
// (clock_timestamp(), not the request's or the transaction's start), so a link that expires while
// the request waits for a lock or the database is refused.
const SPEND = Prisma.sql`UPDATE sign_in_links SET used_at = clock_timestamp()`;
const STILL_LIVE = Prisma.sql`AND used_at IS NULL AND superseded_at IS NULL
  AND expires_at > clock_timestamp() RETURNING next_path AS "nextPath"`;

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

/** Locks the user row; false when the account is closed. */
async function lockActiveUser(tx: Tx, userId: string): Promise<boolean> {
  const [user] = await tx.$queryRaw<[{ id: string }?]>`
    SELECT id FROM users WHERE id = ${userId}::uuid AND deactivated_at IS NULL FOR UPDATE`;
  return user !== undefined;
}

/**
 * The end of a successful spend, inside its transaction: the letter reached its owner, so the
 * address is proven (first time only), an account from before UL-451 gets the language it signs
 * in with (first time only), and either the device session or the second-factor challenge starts.
 */
async function completeSignIn(
  tx: Tx,
  session: CreateSessionData,
  locale: Locale,
  challenge: LoginChallengeInsert,
): Promise<SpendAccess> {
  // The first email-link sign-in into a never-confirmed account drops access planted before it
  // (pre-hijacking, UL-468). Because the sweep also clears two-factor state, the setting check
  // must happen only after it: such an account never asks for a factor it did not prove ownership of.
  await claimEmailOwnership(tx, session.userId);
  await tx.user.updateMany({ where: { id: session.userId, locale: null }, data: { locale } });
  const user = await tx.user.findUnique({
    where: { id: session.userId },
    select: { totpEnabledAt: true },
  });
  if (user?.totpEnabledAt) {
    await insertLoginChallenge(tx, challenge);
    return 'two_factor_challenge';
  }
  await tx.session.create({ data: session });
  return 'session';
}

@Injectable()
export class EmailLinkRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The active account with this address (case-insensitive), with the address as stored and its
   * saved language (the letter's language, UL-451).
   */
  async findActiveUserByEmail(email: string): Promise<ActiveUser | null> {
    const [user] = await this.prisma.$queryRaw<ActiveUser[]>`
      SELECT id, email, locale FROM users
      WHERE lower(email) = lower(${email}) AND deactivated_at IS NULL`;
    return user ?? null;
  }

  /**
   * Stores a new link and supersedes the user's live one in one transaction. The user row is
   * locked first, so two concurrent requests for one user queue up instead of racing on the
   * one-live-link index. False, and nothing stored, when the account was closed meanwhile (UL-565).
   */
  async replaceLiveLink(link: NewSignInLink, now: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockActiveUser(tx, link.userId))) return false;
      await tx.signInLink.updateMany({
        where: { userId: link.userId, usedAt: null, supersededAt: null },
        data: { supersededAt: now },
      });
      await tx.signInLink.deleteMany({
        where: {
          userId: link.userId,
          expiresAt: { lt: new Date(now.getTime() - KEEP_EXPIRED_LINK_MS) },
        },
      });
      await tx.signInLink.create({ data: { ...link, createdAt: now } });
      return true;
    });
  }

  /** The link with this token hash whose user is still active, if any (live or not). */
  findByTokenHash(tokenHash: string) {
    return this.prisma.signInLink.findFirst({
      where: { tokenHash, user: { deactivatedAt: null } },
      select: { id: true, userId: true },
    });
  }

  /**
   * Checks a code against the user's live link and records the outcome, all under a lock on the
   * user row: concurrent guesses for one user queue up, so none of them reads a wrong-code count
   * another has not written yet, and the per-link and per-day limits hold exactly.
   */
  spendCode(
    userId: string,
    options: {
      maxAttemptsPerLink: number;
      maxWrongPerDay: number;
      lookbackMs: number;
      matches: (link: LiveSignInLink) => boolean;
      /** Written in the same transaction as the spend when no second factor is due. */
      session: CreateSessionData;
      /** Written in the same transaction as the spend when the second factor is due. */
      challenge: LoginChallengeInsert;
      /** The language of the request, saved when the account has none yet. */
      locale: Locale;
    },
  ): Promise<CodeOutcome> {
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockActiveUser(tx, userId))) return { outcome: 'none' };
      const now = new Date();
      const link = await tx.signInLink.findFirst({
        where: {
          userId,
          usedAt: null,
          supersededAt: null,
          expiresAt: { gt: now },
          codeAttempts: { lt: options.maxAttemptsPerLink },
        },
        select: { id: true, userId: true, codeHash: true },
      });
      if (!link) return { outcome: 'none' };

      const wrong = await tx.signInLink.aggregate({
        where: { userId, createdAt: { gt: new Date(now.getTime() - options.lookbackMs) } },
        _sum: { codeAttempts: true },
      });
      if ((wrong._sum.codeAttempts ?? 0) >= options.maxWrongPerDay) {
        return { outcome: 'locked', linkId: link.id };
      }
      if (!options.matches(link)) {
        await tx.signInLink.update({
          where: { id: link.id },
          data: { codeAttempts: { increment: 1 } },
        });
        return { outcome: 'wrong', linkId: link.id };
      }
      const [spent] = await tx.$queryRaw<
        { nextPath: string | null }[]
      >`${SPEND} WHERE id = ${link.id}::uuid ${STILL_LIVE}`;
      if (!spent) return { outcome: 'none' };
      const access = await completeSignIn(tx, options.session, options.locale, {
        ...options.challenge,
        nextPath: spent.nextPath,
      });
      return { outcome: 'used', linkId: link.id, nextPath: spent.nextPath, access };
    });
  }

  /**
   * Spends the link by its token and starts the session in one transaction: one conditional
   * UPDATE, so of two concurrent uses exactly one wins, and a failed session insert rolls the
   * spend back, so the link still works for a retry. Wrong codes never block the token: it has
   * 256 bits and cannot be guessed.
   */
  claim(
    id: string,
    session: CreateSessionData,
    locale: Locale,
    challenge: LoginChallengeInsert,
  ): Promise<SpentLink | null> {
    return this.prisma.$transaction(async (tx) => {
      // The user row first, as the code path and link issuing do: one lock order, no deadlock
      // when the token and the code of one letter arrive together.
      if (!(await lockActiveUser(tx, session.userId))) return null;
      const [spent] = await tx.$queryRaw<
        { nextPath: string | null }[]
      >`${SPEND} WHERE id = ${id}::uuid ${STILL_LIVE}`;
      if (!spent) return null;
      const access = await completeSignIn(tx, session, locale, {
        ...challenge,
        nextPath: spent.nextPath,
      });
      return { nextPath: spent.nextPath, access };
    });
  }
}

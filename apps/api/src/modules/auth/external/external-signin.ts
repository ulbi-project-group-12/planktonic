import { USER_NAME_MAX_LENGTH, USER_NAME_MIN_LENGTH, type Locale } from '@app/contracts';
import {
  ExternalAccountTakenError,
  type ExternalAccountRepository,
} from '../github/github.repository.js';
import type { AcceptedVersions } from '../registration-consent.repository.js';
import {
  type RegistrationDecision,
  type RegistrationRefusal,
  RegistrationRefusedError,
} from '../registration-policy.js';

/**
 * The shared layer of every external sign-in (UL-526): GitHub (UL-160, UL-495), Google (UL-526)
 * and later Apple (UL-522). A provider proves an identity its own way — an OAuth code exchange,
 * a signed ID token — and hands over what it proved; this function decides which local account
 * that identity is, with the same rules for everyone:
 *
 * 1. a known link (provider + stable account id) signs its owner in, whatever the email says now;
 * 2. otherwise a verified provider address that matches exactly one verified local account links
 *    to it (insert-only, respecting tombstones and a different deliberate link);
 * 3. otherwise a new account is created with the link, if the registration settings allow it.
 *
 * The settings (UL-962) are asked by rule 3 alone, so they never refuse a person with an account.
 *
 * The consent of the request (UL-759) is used by rule 3 alone: it belongs to the account it creates.
 * Without one the account is created all the same, because installed apps do not send it yet.
 *
 * Refusals are values, not exceptions: each provider maps them to its own error codes.
 */

/** The exact link row that authorized a sign-in; null for a verified-email basis without one. */
export interface ExternalLoginLink {
  id: string;
  providerAccountId: string;
}

/** Why an external identity cannot sign in here. */
export type ExternalLoginRefusal =
  /** The matched or linked account is deactivated (UL-565: banned). */
  | 'deactivated'
  /** The provider has not verified the account's (primary) address. */
  | 'no_verified_email'
  /** Only undeliverable addresses (GitHub's noreply alias): nobody could recover the account. */
  | 'no_deliverable_email'
  /** The matching local account never confirmed its address: linking it would be a takeover. */
  | 'email_unverified'
  /** Several verified local accounts match: refuse rather than guess. */
  | 'email_ambiguous'
  /** The owner unlinked this provider account; only a deliberate re-link lifts that. */
  | 'unlinked'
  /** The provider account is linked to someone else. */
  | 'account_taken'
  /** There is no account, and the registration settings do not let one be created. */
  | RegistrationRefusal;

export type ExternalLoginResolution =
  | { ok: true; userId: string; link: ExternalLoginLink | null }
  | { ok: false; reason: ExternalLoginRefusal };

/** The verified, deliverable addresses of an identity: the first names a new account. */
export interface ExternalIdentityEmails {
  /** The address of a new account. */
  identityEmail: string;
  /** Every verified deliverable address, each of which may match a local account. */
  candidateEmails: readonly string[];
}

export interface ExternalIdentity {
  /** The provider's stable account id (GitHub's numeric id, Google's and Apple's `sub`). */
  providerAccountId: string;
  /** The provider-side handle shown in the settings (GitHub login, the Google address). */
  login: string;
  /** The profile name, if the provider gave one. */
  name: string | null;
  /** Prefix of the synthetic name when neither the name nor the login fits (`gh42`). */
  namePrefix: string;
  /**
   * The addresses, loaded only when no link exists: a linked identity must not depend on its
   * current email list (GitHub needs an extra API call for it). A refusal string ends the flow.
   */
  emails: () => Promise<ExternalIdentityEmails | 'no_verified_email' | 'no_deliverable_email'>;
}

export async function resolveExternalLogin(
  repository: ExternalAccountRepository,
  identity: ExternalIdentity,
  locale: Locale,
  allowRegistration: (email: string) => Promise<RegistrationDecision>,
  consent?: AcceptedVersions,
): Promise<ExternalLoginResolution> {
  const { providerAccountId } = identity;
  const refuse = (reason: ExternalLoginRefusal): ExternalLoginResolution => ({
    ok: false,
    reason,
  });
  const signIn = (userId: string, link: ExternalLoginLink | null): ExternalLoginResolution => ({
    ok: true,
    userId,
    link,
  });

  // An already linked identity proves itself by the stable provider id. In particular, a repeat
  // sign-in does not depend on the current state of the account's email list: the owner may later
  // make every address private without losing the link they explicitly created.
  const known = await repository.findLinkWithUser(providerAccountId);
  if (known) {
    if (known.user.deactivatedAt) return refuse('deactivated');
    return signIn(known.userId, { id: known.id, providerAccountId });
  }

  const emails = await identity.emails();
  if (typeof emails === 'string') return refuse(emails);
  const { identityEmail, candidateEmails } = emails;

  /**
   * The local accounts holding any of the provider addresses. One verified account is the match;
   * an unverified one never is — linking it would hand the account to whoever controls the
   * provider account, the pre-hijacking case (the owner proves the address first with an
   * email-link sign-in and links afterwards). Several verified accounts cannot be told apart.
   */
  const signinMatching = async (
    matches: { id: string; email: string; emailVerifiedAt: Date | null }[],
  ): Promise<ExternalLoginResolution> => {
    const verified = matches.filter((user) => user.emailVerifiedAt !== null);
    const [existing] = verified;
    if (!existing) return refuse('email_unverified');
    if (verified.length > 1) return refuse('email_ambiguous');
    // Automatic linking is insert-only. It must neither resurrect a tombstoned account nor
    // replace a different account the owner deliberately linked in the settings. The repository
    // checks both under the unlink lock; `already-linked` still signs the person in because the
    // verified addresses match, it just leaves the existing link untouched.
    const linked = await repository.autoLinkIfAbsent(
      existing.id,
      providerAccountId,
      identity.login,
      existing.email,
    );
    if (linked.outcome === 'tombstoned') return refuse('unlinked');
    if (linked.outcome === 'taken') return refuse('account_taken');
    if (linked.outcome === 'created' || linked.outcome === 'exists') {
      return signIn(existing.id, { id: linked.row.id, providerAccountId });
    }
    return signIn(existing.id, null);
  };

  const matches = await repository.findActiveUsersByEmails(candidateEmails);
  if (matches.length > 0) return signinMatching(matches);

  let created: { id: string; linkId: string } | null = null;
  let refusal: RegistrationRefusal | null = null;
  try {
    const decision = await allowRegistration(identityEmail);
    if (decision.ok) {
      created = await repository.createUserWithLink({
        name: deriveName(identity.login, identity.name, providerAccountId, identity.namePrefix),
        permit: decision.permit,
        locale,
        providerAccountId,
        providerLogin: identity.login,
        consent,
      });
    } else {
      refusal = decision.reason;
    }
  } catch (error) {
    // The user row itself uses ON CONFLICT, so the unique race that can still escape is the
    // external-account insert: another person's deliberate link of the same account won.
    if (error instanceof ExternalAccountTakenError) return refuse('account_taken');
    if (!(error instanceof RegistrationRefusedError)) throw error;
    refusal = error.reason;
  }
  // The insert conflict can also be the benign race of two sign-ins for the same identity: the
  // winner may already have committed both the user and the link. Re-read that state once
  // instead of mistaking the winner's success for a deactivated account. A refusal reads it too:
  // the winner may have registered just before the settings changed, and it is the same person.
  if (!created) {
    const racedLink = await repository.findLinkWithUser(providerAccountId);
    if (racedLink) {
      if (racedLink.user.deactivatedAt) return refuse('deactivated');
      return signIn(racedLink.userId, { id: racedLink.id, providerAccountId });
    }
    const racedUsers = await repository.findActiveUsersByEmails(candidateEmails);
    if (racedUsers.length > 0) return signinMatching(racedUsers);
    // A closed registration is no news to the owner of a blocked account: they hear of the block.
    if (refusal && !(await repository.isEmailTaken(identityEmail))) return refuse(refusal);
    return refuse('deactivated');
  }
  return signIn(created.id, { id: created.linkId, providerAccountId });
}

/**
 * The display name of an account an external sign-in creates. Provider names are free-form (up
 * to the users table's limit of 15 characters they often are not), so the profile name, then the
 * login, then a synthetic fallback are tried until one fits the contract's rules.
 */
export function deriveName(
  login: string,
  profileName: string | null,
  accountId: string,
  namePrefix = 'gh',
): string {
  const fallback = `${namePrefix}${accountId}`;
  for (const candidate of [profileName?.trim(), login, fallback]) {
    if (!candidate) continue;
    const clean = truncateUtf16(
      candidate.replaceAll('\u0000', '').trim(),
      USER_NAME_MAX_LENGTH,
    ).trim();
    if (clean.length >= USER_NAME_MIN_LENGTH) return clean;
  }
  return fallback.slice(0, USER_NAME_MAX_LENGTH);
}

/**
 * At most `max` UTF-16 code units (the contract's length unit), never ending in half of a
 * surrogate pair: a cut through an emoji would leave a lone surrogate that the database either
 * refuses or stores as U+FFFD.
 */
function truncateUtf16(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

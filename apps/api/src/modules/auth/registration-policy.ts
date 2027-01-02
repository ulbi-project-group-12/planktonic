import { domainToASCII } from 'node:url';
import { Injectable } from '@nestjs/common';
import type { REGISTRATION_REFUSAL_CODES, RegistrationMode } from '@app/contracts';
import { apiError } from '../../core/errors/api-error.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { RegisterRepository } from './register/register.repository.js';

/** Why no account is created. */
export type RegistrationRefusal =
  'registration_closed' | 'registration_invite_required' | 'email_domain_not_allowed';

/** The api code of each refusal. */
export const REGISTRATION_CODES = {
  registration_closed: 'auth.registration_closed',
  registration_invite_required: 'auth.registration_invite_required',
  email_domain_not_allowed: 'auth.email_domain_not_allowed',
} as const satisfies Record<RegistrationRefusal, (typeof REGISTRATION_REFUSAL_CODES)[number]>;

/** The rules changed between the check and the insert: the transaction rolls back. */
export class RegistrationRefusedError extends Error {
  constructor(readonly reason: RegistrationRefusal) {
    super('The account may not be created');
    this.name = 'RegistrationRefusedError';
  }
}

/**
 * The right to create one account with one address. Only `RegistrationPolicy.allow` makes it (the
 * class is exported as a type), and every repository method that inserts a user takes one: an
 * account cannot be created past the policy, or with an address the policy did not see.
 */
class RegistrationPermit {
  readonly #confirm: (tx: Prisma.TransactionClient) => Promise<void>;

  constructor(
    readonly email: string,
    confirm: (tx: Prisma.TransactionClient) => Promise<void>,
  ) {
    this.#confirm = confirm;
  }

  /**
   * Asks again, first thing in the transaction that inserts the account. Throws
   * `RegistrationRefusedError` when the answer is no longer yes.
   */
  confirm(tx: Prisma.TransactionClient): Promise<void> {
    return this.#confirm(tx);
  }
}

export type { RegistrationPermit };

export type RegistrationDecision =
  { ok: true; permit: RegistrationPermit } | { ok: false; reason: RegistrationRefusal };

/** The domain after the last `@`, as the domain lists store it: ASCII, lower case, no final dot. */
export function emailDomain(email: string): string {
  const at = email.lastIndexOf('@');
  if (at === -1) return '';
  return domainToASCII(email.slice(at + 1).trim()).replace(/\.$/, '');
}

/**
 * Who may create an account (UL-962): the admin settings of the registration mode and of the email
 * domains. It is asked only when an account is about to be created: a person who has one signs in
 * and accepts invitations whatever the settings say, also when they cannot be read.
 */
@Injectable()
export class RegistrationPolicy {
  constructor(
    private readonly settings: SettingsService,
    private readonly repository: RegisterRepository,
  ) {}

  /**
   * May an account with this address be created now? Decided without a look at the accounts, so a
   * refusal never says whether the address is registered, and an unknown, used, expired and revoked
   * invitation get one answer. `503` when the settings could not be read for a minute (ADR-0007):
   * they may have been closed since.
   */
  async allow(input: { email: string; inviteTokenHash?: string }): Promise<RegistrationDecision> {
    if (!(await this.settings.ensureFresh())) throw apiError(503, 'service.unavailable');
    const { email, inviteTokenHash } = input;
    const reason = await this.refusal(email, () =>
      inviteTokenHash === undefined
        ? Promise.resolve(false)
        : this.repository.hasLiveInvite(inviteTokenHash),
    );
    if (reason) return { ok: false, reason };
    return {
      ok: true,
      permit: new RegistrationPermit(email, async (tx) => {
        const changed = await this.refusal(email, () =>
          inviteTokenHash === undefined
            ? Promise.resolve(false)
            : this.repository.lockLiveInvite(tx, inviteTokenHash),
        );
        if (changed) throw new RegistrationRefusedError(changed);
      }),
    };
  }

  /** The mode for the public options. `503` rather than a guess when the settings are too old. */
  mode(): RegistrationMode {
    if (!this.settings.isFresh()) throw apiError(503, 'service.unavailable');
    return this.settings.get('access.registration_mode');
  }

  private async refusal(
    email: string,
    invited: () => Promise<boolean>,
  ): Promise<RegistrationRefusal | null> {
    const mode = this.settings.get('access.registration_mode');
    if (mode === 'closed') return 'registration_closed';
    if (mode === 'invite_only' && !(await invited())) return 'registration_invite_required';
    return this.domainAllowed(email) ? null : 'email_domain_not_allowed';
  }

  /** An exact match: a subdomain is another domain. The denylist wins; an empty allowlist is open. */
  private domainAllowed(email: string): boolean {
    const allowed = this.settings.get('access.email_domain_allowlist');
    const denied = this.settings.get('access.email_domain_denylist');
    if (allowed.length === 0 && denied.length === 0) return true;
    const domain = emailDomain(email);
    if (domain === '' || denied.includes(domain)) return false;
    return allowed.length === 0 || allowed.includes(domain);
  }
}

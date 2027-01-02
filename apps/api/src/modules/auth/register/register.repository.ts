import { Injectable } from '@nestjs/common';
import type { Locale, RegisterResponse } from '@app/contracts';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import {
  type AcceptedVersions,
  insertRegistrationConsent,
} from '../registration-consent.repository.js';
import type { RegistrationPermit } from '../registration-policy.js';

@Injectable()
export class RegisterRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Nothing is written on an address conflict, so a 409 registration spends no letter quota and
   * leaves no trace. The first confirmation token no longer commits with the account: the quota
   * that gates it can only be spent once the account exists (UL-158 review), so it is written
   * right after — and a crash in between only means the ordinary resend, as over-quota already.
   *
   * The consent (UL-759) commits with the account or not at all, and only for the account this
   * call inserts: a conflict writes nothing to the account that holds the address.
   *
   * The address is the permit's, the one the registration settings were asked about (UL-962).
   */
  async create(
    name: string,
    permit: RegistrationPermit,
    passwordHash: string,
    locale: Locale,
    consent?: AcceptedVersions,
  ): Promise<RegisterResponse | null> {
    return this.prisma.$transaction(async (tx) => {
      await permit.confirm(tx);
      const [user] = await tx.$queryRaw<RegisterResponse[]>`
        INSERT INTO users (name, email, password_hash, locale)
        VALUES (${name}, ${permit.email}, ${passwordHash}, ${locale})
        ON CONFLICT (lower(email)) DO NOTHING
        RETURNING id, name, email`;
      if (!user) return null;
      if (consent) await insertRegistrationConsent(tx, user.id, consent, 'REGISTER_EMAIL', locale);
      return user;
    });
  }

  /** Whether the invitation can still be accepted: the rule of `requireActiveInvite`. */
  async hasLiveInvite(tokenHash: string): Promise<boolean> {
    const live = await this.prisma.invite.findFirst({
      where: {
        tokenHash,
        revokedAt: null,
        consumedAt: null,
        expiresAt: { gt: new Date() },
        createdBy: { deactivatedAt: null },
      },
      select: { id: true },
    });
    return live !== null;
  }

  /**
   * The same inside the transaction that creates the account. The share lock makes a revocation
   * either commit before this read, and then it is seen, or wait until the account is stored.
   * The inviter's row is read without a lock: a block seen here refuses, a later one does not wait.
   */
  async lockLiveInvite(tx: Prisma.TransactionClient, tokenHash: string): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT i.id FROM invites i
      JOIN users u ON u.id = i.created_by_id
      WHERE i.token_hash = ${tokenHash} AND i.revoked_at IS NULL AND i.consumed_at IS NULL
        AND i.expires_at > now() AND u.deactivated_at IS NULL
      FOR SHARE OF i`;
    return rows.length > 0;
  }
}

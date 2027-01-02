import { Injectable } from '@nestjs/common';
import type { Locale, RegisterResponse } from '@app/contracts';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import {
  type AcceptedVersions,
  insertRegistrationConsent,
} from '../registration-consent.repository.js';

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
   */
  async create(
    name: string,
    email: string,
    passwordHash: string,
    locale: Locale,
    consent?: AcceptedVersions,
  ): Promise<RegisterResponse | null> {
    return this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<RegisterResponse[]>`
        INSERT INTO users (name, email, password_hash, locale)
        VALUES (${name}, ${email}, ${passwordHash}, ${locale})
        ON CONFLICT (lower(email)) DO NOTHING
        RETURNING id, name, email`;
      if (!user) return null;
      if (consent) await insertRegistrationConsent(tx, user.id, consent, 'REGISTER_EMAIL', locale);
      return user;
    });
  }
}

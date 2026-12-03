import { Injectable } from '@nestjs/common';
import type { Locale, RegisterResponse } from '@app/contracts';
import { PrismaService } from '../../../core/prisma/prisma.service.js';

@Injectable()
export class RegisterRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Nothing is written on an address conflict, so a 409 registration spends no letter quota and
   * leaves no trace. The first confirmation token no longer commits with the account: the quota
   * that gates it can only be spent once the account exists (UL-158 review), so it is written
   * right after — and a crash in between only means the ordinary resend, as over-quota already.
   */
  async create(
    name: string,
    email: string,
    passwordHash: string,
    locale: Locale,
  ): Promise<RegisterResponse | null> {
    const [user] = await this.prisma.$queryRaw<RegisterResponse[]>`
      INSERT INTO users (name, email, password_hash, locale)
      VALUES (${name}, ${email}, ${passwordHash}, ${locale})
      ON CONFLICT (lower(email)) DO NOTHING
      RETURNING id, name, email`;
    return user ?? null;
  }
}

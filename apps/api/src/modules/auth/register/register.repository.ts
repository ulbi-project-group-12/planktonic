import { Injectable } from '@nestjs/common';
import type { Locale, RegisterResponse } from '@app/contracts';
import { PrismaService } from '../../../core/prisma/prisma.service.js';

/** The first confirmation token (UL-158), written with the account in one transaction. */
export interface FirstVerification {
  id: string;
  tokenHash: string;
  requestIp: string | null;
  expiresAt: Date;
}

@Injectable()
export class RegisterRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The account row and its first confirmation token commit together: neither exists without
   * the other, so every registered account can be confirmed. On an address conflict nothing is
   * written — the verification insert is skipped with the user insert that found no row.
   */
  async create(
    name: string,
    email: string,
    passwordHash: string,
    locale: Locale,
    verification: FirstVerification | null,
  ): Promise<RegisterResponse | null> {
    return this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<RegisterResponse[]>`
        INSERT INTO users (name, email, password_hash, locale)
        VALUES (${name}, ${email}, ${passwordHash}, ${locale})
        ON CONFLICT (lower(email)) DO NOTHING
        RETURNING id, name, email`;
      if (!user) return null;
      if (verification) {
        await tx.emailVerification.create({ data: { ...verification, userId: user.id } });
      }
      return user;
    });
  }
}

import { Injectable } from '@nestjs/common';
import type { Locale, RegisterResponse } from '@app/contracts';
import { PrismaService } from '../../../core/prisma/prisma.service.js';

@Injectable()
export class RegisterRepository {
  constructor(private readonly prisma: PrismaService) {}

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

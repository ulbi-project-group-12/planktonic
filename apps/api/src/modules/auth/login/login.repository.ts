import { Injectable } from '@nestjs/common';
import type { Locale } from '@app/contracts';
import { PrismaService } from '../../../core/prisma/prisma.service.js';

interface LoginUser {
  id: string;
  passwordHash: string;
}

@Injectable()
export class LoginRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findActiveByEmail(email: string): Promise<LoginUser | null> {
    const [user] = await this.prisma.$queryRaw<LoginUser[]>`
      SELECT id, password_hash AS "passwordHash"
      FROM users
      WHERE lower(email) = lower(${email}) AND deactivated_at IS NULL`;
    return user ?? null;
  }

  /**
   * The first sign-in of an account created before UL-451 gives it a saved language: the one the
   * person signs in with. A saved choice is never overwritten here.
   */
  async fillLocale(id: string, locale: Locale): Promise<void> {
    await this.prisma.user.updateMany({ where: { id, locale: null }, data: { locale } });
  }
}

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';

interface LoginUser {
  id: string;
  passwordHash: string;
  totpEnabledAt: Date | null;
  deactivatedAt: Date | null;
}

@Injectable()
export class LoginRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The account with this address (case-insensitive), a deactivated one included. */
  async findByEmail(email: string): Promise<LoginUser | null> {
    const [user] = await this.prisma.$queryRaw<LoginUser[]>`
      SELECT id, password_hash AS "passwordHash", totp_enabled_at AS "totpEnabledAt",
        deactivated_at AS "deactivatedAt"
      FROM users
      WHERE lower(email) = lower(${email})`;
    return user ?? null;
  }
}

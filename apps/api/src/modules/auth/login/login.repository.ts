import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';

interface LoginUser {
  id: string;
  passwordHash: string;
  totpEnabledAt: Date | null;
}

@Injectable()
export class LoginRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findActiveByEmail(email: string): Promise<LoginUser | null> {
    const [user] = await this.prisma.$queryRaw<LoginUser[]>`
      SELECT id, password_hash AS "passwordHash", totp_enabled_at AS "totpEnabledAt"
      FROM users
      WHERE lower(email) = lower(${email}) AND deactivated_at IS NULL`;
    return user ?? null;
  }
}

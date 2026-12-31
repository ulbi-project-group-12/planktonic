import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/** Reads for the letters about a ban and an unban (UL-565): the job carries only the two ids. */
@Injectable()
export class AccountLetterRepository {
  constructor(private readonly prisma: PrismaService) {}

  findUser(id: string) {
    return this.prisma.user.findUnique({
      where: { id },
      select: { email: true, locale: true, deactivatedAt: true },
    });
  }

  /** The journal row of the change the letter is about; it must be about this very user. */
  findChange(id: string, userId: string) {
    return this.prisma.auditLog.findFirst({
      where: { id, targetType: 'user', targetId: userId },
      select: { action: true, reason: true, after: true },
    });
  }
}

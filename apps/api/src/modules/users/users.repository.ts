import { Injectable } from '@nestjs/common';
import type { UpdateMeRequest } from '@app/contracts';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

interface StoredProfile {
  id: string;
  name: string;
  email: string;
  tz: string;
  locale: string | null;
  emailVerifiedAt: Date | null;
}

@Injectable()
export class UsersRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  async updateProfile(id: string, patch: UpdateMeRequest): Promise<StoredProfile> {
    return this.prisma.$transaction(async (tx) => {
      // Working hours are counted in the zone: held Telegram messages move with it (UL-358). Compared
      // under a lock like `DndRepository.setUntil`.
      const [zone] =
        patch.tz === undefined
          ? []
          : await tx.$queryRaw<{ changed: boolean }[]>`
              SELECT tz IS DISTINCT FROM ${patch.tz} AS changed
              FROM users WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
      const stored = await tx.user.update({
        where: { id },
        data: patch,
        select: {
          id: true,
          name: true,
          email: true,
          tz: true,
          locale: true,
          emailVerifiedAt: true,
        },
      });
      if (zone?.changed) await this.outbox.add(tx, 'quiet_time.changed', { userId: id });
      return stored;
    });
  }
}

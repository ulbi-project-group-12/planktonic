import { Injectable } from '@nestjs/common';
import type { WorkHours } from '@app/contracts';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

@Injectable()
export class WorkHoursRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The stored JSON as it is; the service checks it against the contract. */
  async get(userId: string): Promise<unknown> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { workHours: true },
    });
    return user.workHours;
  }

  async set(userId: string, workHours: WorkHours | null): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      // SQL NULL, not the JSON value null: "not set" is the column being empty.
      data: { workHours: workHours ?? Prisma.DbNull },
    });
  }
}

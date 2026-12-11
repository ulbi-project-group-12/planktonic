import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';

const scheduleSelect = {
  id: true,
  enabled: true,
  localTime: true,
  days: true,
  tz: true,
} as const;

export interface ScheduledConfig {
  id: string;
  enabled: boolean;
  localTime: string;
  days: number[];
  tz: string;
}

/** The schedule fields of standup configurations, for the Job Scheduler sync (UL-371). */
@Injectable()
export class StandupScheduleRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Runs `apply` with the configuration's schedule as it is once a transaction-scoped advisory lock
   * per configuration is held, and keeps the lock until `apply` is done. Every scheduler change
   * (a save's sync, the worker's reconcile, in any process) goes through here, so reading the
   * settings and changing Redis are one step: a sync that read an older state can no longer
   * undo the scheduler of a newer save, because that save's own sync reads after it.
   */
  withLockedSchedule<T>(
    configId: string,
    apply: (config: ScheduledConfig | null) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`standup_schedule:${configId}`}))`;
        const config = await tx.standupConfig.findUnique({
          where: { id: configId },
          select: scheduleSelect,
        });
        return apply(config);
      },
      // Redis calls run inside: a slow Redis must not end the transaction under them.
      { timeout: 30_000 },
    );
  }

  listEnabledSchedules(): Promise<ScheduledConfig[]> {
    return this.prisma.standupConfig.findMany({ where: { enabled: true }, select: scheduleSelect });
  }
}

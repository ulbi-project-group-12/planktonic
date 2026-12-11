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

  findSchedule(configId: string): Promise<ScheduledConfig | null> {
    return this.prisma.standupConfig.findUnique({
      where: { id: configId },
      select: scheduleSelect,
    });
  }

  listEnabledSchedules(): Promise<ScheduledConfig[]> {
    return this.prisma.standupConfig.findMany({ where: { enabled: true }, select: scheduleSelect });
  }
}

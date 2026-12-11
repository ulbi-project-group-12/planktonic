import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { StandupScheduleRepository } from './standup-schedule.repository.js';
import { StandupSchedulerService } from './standup-scheduler.service.js';
import { StandupsController } from './standups.controller.js';
import { StandupsRepository } from './standups.repository.js';
import { StandupsService } from './standups.service.js';

@Module({
  imports: [AccessModule, QueueModule.forFeature(QUEUES.standupRemind)],
  controllers: [StandupsController],
  providers: [
    StandupsService,
    StandupsRepository,
    StandupScheduleRepository,
    StandupSchedulerService,
  ],
  exports: [StandupsRepository],
})
export class StandupsModule {}

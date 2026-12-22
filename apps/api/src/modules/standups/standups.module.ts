import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { MessagesModule } from '../messages/messages.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { ThreadsModule } from '../threads/threads.module.js';
import { StandupAnswersRepository } from './standup-answers.repository.js';
import { StandupAnswersService } from './standup-answers.service.js';
import { StandupScheduleRepository } from './standup-schedule.repository.js';
import { StandupSchedulerService } from './standup-scheduler.service.js';
import { StandupsController } from './standups.controller.js';
import { StandupsRepository } from './standups.repository.js';
import { StandupsService } from './standups.service.js';

@Module({
  imports: [
    AccessModule,
    MessagesModule,
    QueueModule.forFeature(QUEUES.standupRemind),
    RateLimitModule,
    RealtimeModule,
    ThreadsModule,
  ],
  controllers: [StandupsController],
  providers: [
    StandupsService,
    StandupsRepository,
    StandupScheduleRepository,
    StandupSchedulerService,
    StandupAnswersRepository,
    StandupAnswersService,
  ],
  exports: [StandupsRepository],
})
export class StandupsModule {}

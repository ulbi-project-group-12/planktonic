import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { MetricsModule } from '../../core/metrics/metrics.module.js';
import { PushProducerModule } from '../push/push.module.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { ReactionsModule } from '../reactions/reactions.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { TasksModule } from '../tasks/tasks.module.js';
import { MessagesController } from './messages.controller.js';
import { MessagesRepository } from './messages.repository.js';
import { MessagesService } from './messages.service.js';

@Module({
  imports: [
    AccessModule,
    MetricsModule,
    PushProducerModule,
    RateLimitModule,
    ReactionsModule,
    RealtimeModule,
    TasksModule,
  ],
  controllers: [MessagesController],
  providers: [MessagesService, MessagesRepository],
  // Scheduled messages (UL-201) send through the same path.
  // The threads module (UL-242) reuses the send locks, the presenter and the idempotency lookup.
  exports: [MessagesService, MessagesRepository],
})
export class MessagesModule {}

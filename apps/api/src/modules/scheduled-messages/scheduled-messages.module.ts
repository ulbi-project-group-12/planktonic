import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { MessagesModule } from '../messages/messages.module.js';
import { ScheduledMessageQueue } from './scheduled-message-queue.js';
import { ScheduledMessageSender } from './scheduled-message-sender.js';
import { ScheduledMessagesController } from './scheduled-messages.controller.js';
import { ScheduledMessagesRepository } from './scheduled-messages.repository.js';
import { ScheduledMessagesService } from './scheduled-messages.service.js';

/**
 * The api side of scheduled messages (UL-201): the routes and the producer. The processor that
 * sends them is in `ScheduledMessagesWorkerModule`, imported by `WorkerModule` only.
 */
@Module({
  imports: [
    AccessModule,
    MessagesModule,
    QueueModule.forFeature(QUEUES.scheduledMessages),
    RateLimitModule,
  ],
  controllers: [ScheduledMessagesController],
  providers: [
    ScheduledMessagesService,
    ScheduledMessagesRepository,
    ScheduledMessageQueue,
    ScheduledMessageSender,
  ],
})
export class ScheduledMessagesModule {}

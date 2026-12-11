import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { MetricsModule } from '../../core/metrics/metrics.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { MessagesRepository } from '../messages/messages.repository.js';
import { MessagesService } from '../messages/messages.service.js';
import { PushProducerModule } from '../push/push.module.js';
import { ReactionsRepository } from '../reactions/reactions.repository.js';
import { TasksRepository } from '../tasks/tasks.repository.js';
import { ScheduledMessageQueue } from './scheduled-message-queue.js';
import { ScheduledMessageSender } from './scheduled-message-sender.js';
import { ScheduledMessagesProcessor } from './scheduled-messages.processor.js';
import { ScheduledMessagesRepository } from './scheduled-messages.repository.js';

/**
 * The worker side of scheduled messages (UL-201), imported by `WorkerModule` only. It sends
 * through the api's own `MessagesService`, so a scheduled message takes the exact path of a typed
 * one (access, `seq`, idempotency, `message:new`). Its realtime events go out through the worker's
 * global RealtimePublisher, the `rt:relay` publisher (UL-259, WorkerRealtimeModule), which the api
 * replicas check against the contract and emit. Not `MessagesModule` itself: that one brings the
 * HTTP controllers and the Socket.IO gateway, which a worker has no use for.
 */
@Module({
  imports: [
    AccessModule,
    MetricsModule,
    // The per-user send limit counts a scheduled send like a typed one (UL-417); over it, a 429 is
    // transient and the job retries.
    RateLimitModule,
    // A scheduled message notifies like a typed one: the same push job per new message (UL-497).
    PushProducerModule,
    QueueModule.forFeature(QUEUES.scheduledMessages),
  ],
  providers: [
    MessagesService,
    MessagesRepository,
    TasksRepository,
    ReactionsRepository,
    ScheduledMessagesRepository,
    ScheduledMessageQueue,
    ScheduledMessageSender,
    ScheduledMessagesProcessor,
  ],
})
export class ScheduledMessagesWorkerModule {}

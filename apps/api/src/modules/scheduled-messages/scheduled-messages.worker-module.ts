import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { MetricsModule } from '../../core/metrics/metrics.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { RedisConnectionLifecycle } from '../../core/realtime/redis-connection.lifecycle.js';
import { WorkerRealtimeBinding } from '../../core/realtime/worker-realtime.js';
import { MessagesRepository } from '../messages/messages.repository.js';
import { MessagesService } from '../messages/messages.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';
import { TasksRepository } from '../tasks/tasks.repository.js';
import { ScheduledMessageQueue } from './scheduled-message-queue.js';
import { ScheduledMessageSender } from './scheduled-message-sender.js';
import { ScheduledMessagesProcessor } from './scheduled-messages.processor.js';
import { ScheduledMessagesRepository } from './scheduled-messages.repository.js';

/**
 * The worker side of scheduled messages (UL-201), imported by `WorkerModule` only. It sends
 * through the api's own `MessagesService`, so a scheduled message takes the exact path of a typed
 * one (access, `seq`, idempotency, `message:new`), with the realtime emits going out through the
 * Redis Streams adapter (WorkerRealtimeBinding). Not `MessagesModule` itself: that one brings the
 * HTTP controllers and the Socket.IO gateway, which a worker has no use for.
 */
@Module({
  imports: [
    AccessModule,
    MetricsModule,
    // The per-user send limit counts a scheduled send like a typed one (UL-417); over it, a 429 is
    // transient and the job retries.
    RateLimitModule,
    QueueModule.forFeature(QUEUES.scheduledMessages),
  ],
  providers: [
    MessagesService,
    MessagesRepository,
    TasksRepository,
    RealtimeService,
    { provide: RealtimePublisher, useExisting: RealtimeService },
    RedisConnectionLifecycle,
    WorkerRealtimeBinding,
    ScheduledMessagesRepository,
    ScheduledMessageQueue,
    ScheduledMessageSender,
    ScheduledMessagesProcessor,
  ],
})
export class ScheduledMessagesWorkerModule {}

import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { MentionNotificationProcessor } from './mention-notification.processor.js';
import { NotificationCenterService } from './notification-center.service.js';
import { NotificationEventsService } from './notification-events.service.js';
import { NotificationLevelRepository } from './notification-level.repository.js';
import { NotificationService } from './notification.service.js';
import { NotificationsRepository } from './notifications.repository.js';
import { ThreadDigestProcessor } from './thread-digest.processor.js';
import { ThreadDigestRepository } from './thread-digest.repository.js';

/**
 * The worker side of notifications (UL-341): `NotificationService.notify()` and the source
 * handlers that call it. Imported by `WorkerModule` only, so its processors never run in the api.
 */
@Module({
  // The thread digest checks who may still read the channel and adds its own delayed job (UL-347).
  imports: [AccessModule, QueueModule.forFeature(QUEUES.notifyDigest)],
  providers: [
    NotificationService,
    NotificationsRepository,
    NotificationLevelRepository,
    // The reading side too: NotificationEventsService builds event items by its rules (UL-342).
    NotificationCenterService,
    NotificationEventsService,
    MentionNotificationProcessor,
    ThreadDigestRepository,
    ThreadDigestProcessor,
  ],
  exports: [NotificationService, NotificationEventsService],
})
export class NotificationsWorkerModule {}

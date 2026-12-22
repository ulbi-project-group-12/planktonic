import { Module } from '@nestjs/common';
import { MentionNotificationProcessor } from './mention-notification.processor.js';
import { NotificationLevelRepository } from './notification-level.repository.js';
import { NotificationService } from './notification.service.js';
import { NotificationsRepository } from './notifications.repository.js';

/**
 * The worker side of notifications (UL-341): `NotificationService.notify()` and the source
 * handlers that call it. Imported by `WorkerModule` only, so its processors never run in the api.
 */
@Module({
  providers: [
    NotificationService,
    NotificationsRepository,
    NotificationLevelRepository,
    MentionNotificationProcessor,
  ],
  exports: [NotificationService],
})
export class NotificationsWorkerModule {}

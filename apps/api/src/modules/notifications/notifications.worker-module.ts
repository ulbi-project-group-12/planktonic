import { Module } from '@nestjs/common';
import { MentionNotificationProcessor } from './mention-notification.processor.js';
import { NotificationService } from './notification.service.js';
import { NotificationsRepository } from './notifications.repository.js';

/**
 * The worker side of notifications (UL-341): `NotificationService.notify()` and the source
 * handlers that call it. Imported by `WorkerModule` only, so its processors never run in the api.
 */
@Module({
  providers: [NotificationService, NotificationsRepository, MentionNotificationProcessor],
  exports: [NotificationService],
})
export class NotificationsWorkerModule {}

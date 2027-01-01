import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { TelegramWorkerModule } from '../telegram/telegram.worker-module.js';
import { DeliveryScheduleService } from './delivery/delivery-schedule.service.js';
import { NotificationDeliveryProcessor } from './delivery/notification-delivery.processor.js';
import { NotificationDeliveryRepository } from './delivery/notification-delivery.repository.js';
import { TelegramMessageService } from './delivery/telegram-message.service.js';
import { TelegramPace } from './delivery/telegram-pace.js';
import { TelegramSendProcessor } from './delivery/telegram-send.processor.js';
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
  imports: [
    AccessModule,
    QueueModule.forFeature(QUEUES.notifyDigest, QUEUES.notifyDeliver, QUEUES.telegramSend),
    TelegramWorkerModule,
  ],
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
    // Delivery outside the app (UL-356): Telegram.
    NotificationDeliveryRepository,
    TelegramMessageService,
    DeliveryScheduleService,
    TelegramPace,
    NotificationDeliveryProcessor,
    TelegramSendProcessor,
  ],
  exports: [NotificationService, NotificationEventsService],
})
export class NotificationsWorkerModule {}

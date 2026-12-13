import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { NotificationCenterService } from './notification-center.service.js';
import { NotificationsController } from './notifications.controller.js';
import { NotificationsRepository } from './notifications.repository.js';

/**
 * The reading side of the notification center (UL-341): `GET /notifications`. The writer,
 * `NotificationService`, runs in the worker (`NotificationsWorkerModule`).
 */
@Module({
  imports: [AccessModule],
  controllers: [NotificationsController],
  providers: [NotificationCenterService, NotificationsRepository],
})
export class NotificationCenterModule {}

import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { DndController } from './dnd.controller.js';
import { DndRepository } from './dnd.repository.js';
import { DndService } from './dnd.service.js';
import { NotificationCenterService } from './notification-center.service.js';
import { NotificationsController } from './notifications.controller.js';
import { NotificationsRepository } from './notifications.repository.js';
import { WorkHoursController } from './work-hours.controller.js';
import { WorkHoursRepository } from './work-hours.repository.js';
import { WorkHoursService } from './work-hours.service.js';

/**
 * Notification settings, quiet time and the notification center (phase 11). `quiet-time.ts`
 * holds the pure rules. The writer, `NotificationService`, runs in the worker
 * (`NotificationsWorkerModule`).
 */
@Module({
  imports: [AccessModule],
  controllers: [DndController, WorkHoursController, NotificationsController],
  providers: [
    DndService,
    DndRepository,
    WorkHoursService,
    WorkHoursRepository,
    NotificationCenterService,
    NotificationsRepository,
  ],
})
export class NotificationsModule {}

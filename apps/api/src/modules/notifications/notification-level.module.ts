import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { NotificationLevelController } from './notification-level.controller.js';
import { NotificationLevelRepository } from './notification-level.repository.js';
import { NotificationLevelService } from './notification-level.service.js';

/** The api side of channel notification levels (UL-348); `notify()` applies them in the worker. */
@Module({
  imports: [AccessModule],
  controllers: [NotificationLevelController],
  providers: [NotificationLevelService, NotificationLevelRepository],
})
export class NotificationLevelModule {}

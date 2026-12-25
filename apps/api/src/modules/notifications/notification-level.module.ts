import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { MessagesModule } from '../messages/messages.module.js';
import { NotificationLevelWriteRepository } from './notification-level-write.repository.js';
import { NotificationLevelController } from './notification-level.controller.js';
import { NotificationLevelRepository } from './notification-level.repository.js';
import { NotificationLevelService } from './notification-level.service.js';
import { ProjectNotificationLevelController } from './project-notification-level.controller.js';

/** The api side of channel and project notification levels (UL-348, UL-349); `notify()` applies them in the worker. */
@Module({
  imports: [AccessModule, MessagesModule],
  controllers: [NotificationLevelController, ProjectNotificationLevelController],
  providers: [
    NotificationLevelService,
    NotificationLevelRepository,
    NotificationLevelWriteRepository,
  ],
})
export class NotificationLevelModule {}

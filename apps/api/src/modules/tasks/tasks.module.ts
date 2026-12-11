import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { TaskEventsController } from './task-events.controller.js';
import { TaskEventsRepository } from './task-events.repository.js';
import { TaskEventsService } from './task-events.service.js';
import { TaskLinkedMessagesController } from './task-message-links.controller.js';
import { TaskMessageLinksRepository } from './task-message-links.repository.js';
import { TaskMessageLinksService } from './task-message-links.service.js';
import { TasksController } from './tasks.controller.js';
import { TasksRepository } from './tasks.repository.js';
import { TasksService } from './tasks.service.js';

@Module({
  imports: [AccessModule, RealtimeModule],
  controllers: [TasksController, TaskEventsController, TaskLinkedMessagesController],
  providers: [
    TasksService,
    TasksRepository,
    TaskEventsService,
    TaskEventsRepository,
    TaskMessageLinksService,
    TaskMessageLinksRepository,
  ],
  exports: [TasksRepository],
})
export class TasksModule {}

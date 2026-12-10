import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { TaskLinkedMessagesController } from './task-message-links.controller.js';
import { TaskMessageLinksRepository } from './task-message-links.repository.js';
import { TaskMessageLinksService } from './task-message-links.service.js';
import { TasksController } from './tasks.controller.js';
import { TasksRepository } from './tasks.repository.js';
import { TasksService } from './tasks.service.js';

@Module({
  imports: [AccessModule],
  controllers: [TasksController, TaskLinkedMessagesController],
  providers: [TasksService, TasksRepository, TaskMessageLinksService, TaskMessageLinksRepository],
  exports: [TasksRepository],
})
export class TasksModule {}

import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { ChecklistController } from './checklist.controller.js';
import { ChecklistRepository } from './checklist.repository.js';
import { ChecklistService } from './checklist.service.js';
import { TaskEventsController } from './task-events.controller.js';
import { TaskFilesController } from './task-files.controller.js';
import { TaskFilesRepository } from './task-files.repository.js';
import { TaskFilesService } from './task-files.service.js';
import { TaskEventsRepository } from './task-events.repository.js';
import { TaskEventsService } from './task-events.service.js';
import { TaskLinkedMessagesController } from './task-message-links.controller.js';
import { TaskMessageLinksRepository } from './task-message-links.repository.js';
import { TaskMessageLinksService } from './task-message-links.service.js';
import { TaskNumbersRepository } from './task-numbers.repository.js';
import { TaskNumbersService } from './task-numbers.service.js';
import { TasksController } from './tasks.controller.js';
import { TasksRepository } from './tasks.repository.js';
import { TasksService } from './tasks.service.js';

@Module({
  imports: [AccessModule, RealtimeModule],
  controllers: [
    TasksController,
    ChecklistController,
    TaskEventsController,
    TaskLinkedMessagesController,
    TaskFilesController,
  ],
  providers: [
    TasksService,
    TasksRepository,
    ChecklistService,
    ChecklistRepository,
    TaskEventsService,
    TaskEventsRepository,
    TaskMessageLinksService,
    TaskMessageLinksRepository,
    TaskFilesService,
    TaskFilesRepository,
    TaskNumbersService,
    TaskNumbersRepository,
  ],
  exports: [TasksRepository, TasksService, TaskNumbersService, TaskNumbersRepository],
})
export class TasksModule {}

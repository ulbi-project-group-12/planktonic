import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { ChecklistController } from './checklist.controller.js';
import { ChecklistRepository } from './checklist.repository.js';
import { ChecklistService } from './checklist.service.js';
import { TaskEventsController } from './task-events.controller.js';
import { TaskEventsRepository } from './task-events.repository.js';
import { TaskEventsService } from './task-events.service.js';
import { TasksController } from './tasks.controller.js';
import { TasksRepository } from './tasks.repository.js';
import { TasksService } from './tasks.service.js';

@Module({
  imports: [AccessModule, RealtimeModule],
  controllers: [TasksController, ChecklistController, TaskEventsController],
  providers: [
    TasksService,
    TasksRepository,
    ChecklistService,
    ChecklistRepository,
    TaskEventsService,
    TaskEventsRepository,
  ],
  exports: [TasksRepository],
})
export class TasksModule {}

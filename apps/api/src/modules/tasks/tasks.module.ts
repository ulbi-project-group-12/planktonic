import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { TaskEventsController } from './task-events.controller.js';
import { TaskEventsRepository } from './task-events.repository.js';
import { TaskEventsService } from './task-events.service.js';
import { TasksController } from './tasks.controller.js';
import { TasksRepository } from './tasks.repository.js';
import { TasksService } from './tasks.service.js';

@Module({
  imports: [AccessModule, RealtimeModule],
  controllers: [TasksController, TaskEventsController],
  providers: [TasksService, TasksRepository, TaskEventsService, TaskEventsRepository],
  exports: [TasksRepository],
})
export class TasksModule {}

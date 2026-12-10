import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { ChecklistController } from './checklist.controller.js';
import { ChecklistRepository } from './checklist.repository.js';
import { ChecklistService } from './checklist.service.js';
import { TasksController } from './tasks.controller.js';
import { TasksRepository } from './tasks.repository.js';
import { TasksService } from './tasks.service.js';

@Module({
  imports: [AccessModule],
  controllers: [TasksController, ChecklistController],
  providers: [TasksService, TasksRepository, ChecklistService, ChecklistRepository],
  exports: [TasksRepository],
})
export class TasksModule {}

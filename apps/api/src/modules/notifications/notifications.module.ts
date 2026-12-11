import { Module } from '@nestjs/common';
import { DndController } from './dnd.controller.js';
import { DndRepository } from './dnd.repository.js';
import { DndService } from './dnd.service.js';
import { WorkHoursController } from './work-hours.controller.js';
import { WorkHoursRepository } from './work-hours.repository.js';
import { WorkHoursService } from './work-hours.service.js';

/** Notification settings and quiet time (phase 11). `quiet-time.ts` holds the pure rules. */
@Module({
  controllers: [DndController, WorkHoursController],
  providers: [DndService, DndRepository, WorkHoursService, WorkHoursRepository],
})
export class NotificationsModule {}

import { Module } from '@nestjs/common';
import { DndController } from './dnd.controller.js';
import { DndRepository } from './dnd.repository.js';
import { DndService } from './dnd.service.js';

/** Notification settings and quiet time (phase 11). `quiet-time.ts` holds the pure rules. */
@Module({
  controllers: [DndController],
  providers: [DndService, DndRepository],
})
export class NotificationsModule {}

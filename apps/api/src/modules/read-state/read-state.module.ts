import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { ReadStateController } from './read-state.controller.js';
import { ReadStateRepository } from './read-state.repository.js';
import { ReadStateService } from './read-state.service.js';

/** Read marks and unread counts (UL-229). */
@Module({
  imports: [AccessModule, RealtimeModule],
  controllers: [ReadStateController],
  providers: [ReadStateService, ReadStateRepository],
})
export class ReadStateModule {}

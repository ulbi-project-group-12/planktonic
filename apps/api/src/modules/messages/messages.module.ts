import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { MetricsModule } from '../../core/metrics/metrics.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { MessagesController } from './messages.controller.js';
import { MessagesRepository } from './messages.repository.js';
import { MessagesService } from './messages.service.js';

@Module({
  imports: [AccessModule, MetricsModule, RealtimeModule],
  controllers: [MessagesController],
  providers: [MessagesService, MessagesRepository],
})
export class MessagesModule {}

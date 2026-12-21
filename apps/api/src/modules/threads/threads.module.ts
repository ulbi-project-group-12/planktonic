import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { MessagesModule } from '../messages/messages.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { ThreadsController } from './threads.controller.js';
import { ThreadsRepository } from './threads.repository.js';
import { ThreadsService } from './threads.service.js';

/**
 * Thread replies (UL-242): `POST` a reply and `GET` a thread under a channel message; their socket
 * events (UL-245).
 */
@Module({
  imports: [AccessModule, MessagesModule, RateLimitModule, RealtimeModule],
  controllers: [ThreadsController],
  providers: [ThreadsService, ThreadsRepository],
  // A standup answer is a thread reply written in its own transaction (UL-373).
  exports: [ThreadsService, ThreadsRepository],
})
export class ThreadsModule {}

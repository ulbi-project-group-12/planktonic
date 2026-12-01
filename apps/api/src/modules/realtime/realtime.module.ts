import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { RealtimeRooms } from '../../core/realtime/realtime-rooms.js';
import { RedisConnectionLifecycle } from '../../core/realtime/redis-connection.lifecycle.js';
import { AuthModule } from '../auth/auth.module.js';
import { RealtimeDebugController } from './realtime-debug.controller.js';
import { RealtimeGateway } from './realtime.gateway.js';
import { RealtimeService } from './realtime.service.js';

@Module({
  imports: [AccessModule, AuthModule],
  controllers: [RealtimeDebugController],
  providers: [
    RealtimeGateway,
    RealtimeService,
    { provide: RealtimePublisher, useExisting: RealtimeService },
    { provide: RealtimeRooms, useExisting: RealtimeService },
    RedisConnectionLifecycle,
  ],
  exports: [RealtimeService, RealtimePublisher, RealtimeRooms, RedisConnectionLifecycle],
})
export class RealtimeModule {}

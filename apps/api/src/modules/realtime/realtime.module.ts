import { Global, Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { MetricsModule } from '../../core/metrics/metrics.module.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { SessionSockets } from '../../core/realtime/session-sockets.js';
import { RedisConnectionLifecycle } from '../../core/realtime/redis-connection.lifecycle.js';
import { AuthModule } from '../auth/auth.module.js';
import { RealtimeDebugController } from './realtime-debug.controller.js';
import { RealtimeGateway } from './realtime.gateway.js';
import { RealtimeService } from './realtime.service.js';
import { TypingHandlers } from './typing.gateway-handlers.js';

/**
 * Global so that AuthModule, which this module imports for the token verifier, can inject
 * `SessionSockets` without an import cycle.
 */
@Global()
@Module({
  imports: [AccessModule, AuthModule, MetricsModule, RateLimitModule],
  controllers: [RealtimeDebugController],
  providers: [
    RealtimeGateway,
    RealtimeService,
    TypingHandlers,
    { provide: RealtimePublisher, useExisting: RealtimeService },
    { provide: SessionSockets, useExisting: RealtimeService },
    RedisConnectionLifecycle,
  ],
  exports: [RealtimeService, RealtimePublisher, SessionSockets, RedisConnectionLifecycle],
})
export class RealtimeModule {}

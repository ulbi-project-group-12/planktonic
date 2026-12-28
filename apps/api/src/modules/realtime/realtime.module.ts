import { Global, Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { MetricsModule } from '../../core/metrics/metrics.module.js';
import { PresenceConnection } from '../../core/realtime/presence/presence.connection.js';
import { PresenceRepository } from '../../core/realtime/presence/presence.repository.js';
import { PresenceService } from '../../core/realtime/presence/presence.service.js';
import {
  PRESENCE_SERVICE_TIMINGS,
  PRESENCE_TIMINGS_TOKEN,
} from '../../core/realtime/presence/presence.timings.js';
import { LocalRealtimeEmitter } from '../../core/realtime/local-realtime-emitter.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { RealtimeRelaySubscriber } from '../../core/realtime/realtime-relay.subscriber.js';
import { SessionSockets } from '../../core/realtime/session-sockets.js';
import { RedisConnectionLifecycle } from '../../core/realtime/redis-connection.lifecycle.js';
import { StreamLapWatch } from '../../core/realtime/stream-lap-watch.js';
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
    { provide: LocalRealtimeEmitter, useExisting: RealtimeService },
    RealtimeRelaySubscriber,
    RedisConnectionLifecycle,
    StreamLapWatch,
    PresenceConnection,
    PresenceRepository,
    { provide: PRESENCE_TIMINGS_TOKEN, useValue: PRESENCE_SERVICE_TIMINGS },
    PresenceService,
  ],
  exports: [
    RealtimeService,
    RealtimePublisher,
    SessionSockets,
    RedisConnectionLifecycle,
    StreamLapWatch,
    RealtimeRelaySubscriber,
    PresenceService,
  ],
})
export class RealtimeModule {}

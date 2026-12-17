import { Global, Module } from '@nestjs/common';
import { InstanceModule } from '../instance/instance.module.js';
import { RealtimePublisher } from './realtime-publisher.js';
import { SessionSockets } from './session-sockets.js';
import {
  defaultRelayClientFactory,
  RELAY_CLIENT_FACTORY,
  RedisRelayPublisher,
} from './redis-relay.publisher.js';

/**
 * RealtimePublisher for the worker process (UL-259): the same token services inject in the api,
 * bound to the `rt:relay` publisher instead of the Socket.IO server. Global, as RealtimeModule is
 * in the api, so a service shared by both processes injects it the same way.
 */
@Global()
@Module({
  imports: [InstanceModule],
  providers: [
    { provide: RELAY_CLIENT_FACTORY, useValue: defaultRelayClientFactory },
    RedisRelayPublisher,
    { provide: RealtimePublisher, useExisting: RedisRelayPublisher },
    { provide: SessionSockets, useExisting: RedisRelayPublisher },
  ],
  exports: [RealtimePublisher, SessionSockets],
})
export class WorkerRealtimeModule {}

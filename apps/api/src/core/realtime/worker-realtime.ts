import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createAdapter } from '@socket.io/redis-streams-adapter';
import { createClient, type RedisClientType } from 'redis';
import { Server } from 'socket.io';
import { RealtimeService } from '../../modules/realtime/realtime.service.js';
import type { Env } from '../config/env.js';
import { INSTANCE_ID } from '../instance/instance-id.provider.js';
import { RedisConnectionLifecycle } from './redis-connection.lifecycle.js';
import { STREAM_BLOCK_TIME_MS } from './redis-streams.adapter.js';

const REDIS_STARTUP_TIMEOUT_MS = 10_000;

/**
 * The worker's realtime (UL-201): a Socket.IO server with no HTTP listener and no sockets of its
 * own, bound to the same Redis Streams adapter as the api replicas. An emit from the worker goes
 * through the stream, and every api replica delivers it to its local sockets, exactly as an emit
 * from another replica would. So `RealtimeService` (and `publishToChannel`, with its read of the
 * channel's readers at emit time) works unchanged in the worker.
 *
 * The publishing client follows `configureRealtime`: its offline queue is off (an event during an
 * outage is dropped, at most once), the adapter's duplicates keep theirs, and the lifecycle bounds
 * the shutdown.
 */
@Injectable()
export class WorkerRealtimeBinding implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger('Realtime');
  private server?: Server;

  constructor(
    private readonly realtime: RealtimeService,
    private readonly lifecycle: RedisConnectionLifecycle,
    private readonly config: ConfigService<Env, true>,
    @Inject(INSTANCE_ID) private readonly instanceId: string,
  ) {}

  async onModuleInit(): Promise<void> {
    const client: RedisClientType = createClient({
      url: this.config.get('REDIS_URL', { infer: true }),
      name: `worker:${this.instanceId}`,
      disableOfflineQueue: true,
    });
    client.on('error', (error: Error) => {
      this.logger.error('Redis error', error.stack);
    });

    let startupTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        client.connect(),
        new Promise<never>((_, reject) => {
          startupTimer = setTimeout(() => {
            reject(new Error('Redis startup connection timed out'));
          }, REDIS_STARTUP_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      if (client.isOpen) client.destroy();
      throw error;
    } finally {
      clearTimeout(startupTimer);
    }

    const duplicate = client.duplicate.bind(client);
    client.duplicate = ((overrides?: Parameters<typeof duplicate>[0]) => {
      const copy = duplicate({ ...overrides, disableOfflineQueue: false });
      this.lifecycle.track(copy);
      return copy;
    }) as typeof client.duplicate;
    this.lifecycle.register(client);

    const server = new Server();
    server.adapter(createAdapter(client, { blockTimeInMs: STREAM_BLOCK_TIME_MS }));
    this.server = server;
    this.realtime.bindServer(server);
    this.logger.log('Worker realtime bound to the Redis Streams adapter');
  }

  async onApplicationShutdown(): Promise<void> {
    // Closes the adapter, which stops its stream reads; the lifecycle closes the clients.
    await this.server?.close();
  }
}

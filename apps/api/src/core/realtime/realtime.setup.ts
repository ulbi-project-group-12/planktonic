import { Logger, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type RedisClientType } from 'redis';
import type { Env } from '../config/env.js';
import { INSTANCE_ID } from '../instance/instance-id.provider.js';
import { RedisStreamsAdapter } from './redis-streams.adapter.js';
import { RealtimeRelaySubscriber } from './realtime-relay.subscriber.js';
import { RedisConnectionLifecycle } from './redis-connection.lifecycle.js';
import { StreamLapWatch } from './stream-lap-watch.js';

const REDIS_STARTUP_TIMEOUT_MS = 10_000;

export async function configureRealtime(app: INestApplication): Promise<void> {
  const logger = new Logger('Realtime');

  const config = app.get<ConfigService<Env, true>>(ConfigService);
  const lifecycle = app.get(RedisConnectionLifecycle);
  const lapWatch = app.get(StreamLapWatch);

  const redisUrl = config.get('REDIS_URL', { infer: true });
  const instanceId = app.get<string>(INSTANCE_ID);

  // The name (CLIENT SETNAME) carries over to the adapter's duplicated read and sub connections,
  // so `CLIENT LIST` shows which replica holds which connection.
  //
  // This client publishes every emit and room operation (XADD). Its offline queue is off
  // (ADR-0006, amendment): during a Redis outage a publish fails at once and the event is dropped
  // (at most once; the client heals the gap), instead of waiting in memory and going out minutes
  // later to the recipients chosen before the outage, some of whom may have lost access since.
  const redisClient = createClient({
    url: redisUrl,
    name: `api:${instanceId}`,
    disableOfflineQueue: true,
  });

  redisClient.on('error', (error: Error) => {
    logger.error('Redis error', error.stack);
  });

  let startupTimer: NodeJS.Timeout | undefined;
  try {
    // One deadline for every startup step that waits on Redis: the connect here and the relay
    // subscription below.
    const deadline = new Promise<never>((_, reject) => {
      startupTimer = setTimeout(() => {
        reject(new Error('Redis startup connection timed out'));
      }, REDIS_STARTUP_TIMEOUT_MS);
    });
    await Promise.race([redisClient.connect(), deadline]);

    // The adapter duplicates the client for its read and sub connections; route every copy
    // through the lifecycle so shutdown bounds them as well. The copies keep the offline queue:
    // the adapter's XREAD loop retries at once on an error, so without the queue it would spin
    // through an outage instead of waiting for the reconnect. The lap watch follows the XREADs of
    // every copy: only the adapter's reader sends any.
    const duplicate = redisClient.duplicate.bind(redisClient);
    redisClient.duplicate = ((overrides?: Parameters<typeof duplicate>[0]) => {
      const copy = duplicate({ ...overrides, disableOfflineQueue: false });
      lifecycle.track(copy);
      lapWatch.watch(copy);
      return copy;
    }) as typeof redisClient.duplicate;

    const adapter = new RedisStreamsAdapter(app, redisClient, lapWatch);

    app.useWebSocketAdapter(adapter);

    lifecycle.register(redisClient);

    logger.log('Redis Streams adapter configured');

    // Events the worker publishes (UL-259): a subscriber connection of its own (a subscribed
    // client can do nothing else), duplicated through the wrapper above so shutdown bounds it.
    const subscriber = app.get(RealtimeRelaySubscriber, { strict: false });
    await Promise.race([subscriber.start(redisClient.duplicate() as RedisClientType), deadline]);
  } catch (error) {
    if (redisClient.isOpen) {
      redisClient.destroy();
    }

    throw error;
  } finally {
    clearTimeout(startupTimer);
  }
}

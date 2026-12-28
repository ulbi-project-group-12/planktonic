import { Injectable, Logger } from '@nestjs/common';
import type { RedisClientType } from 'redis';
import { LocalRealtimeEmitter } from './local-realtime-emitter.js';
import { parseRelayMessage, RT_RELAY_CHANNEL } from './relay-message.js';

/**
 * The api side of the worker's realtime relay (UL-259): subscribes to `rt:relay` and emits each
 * valid message to the matching sockets of this replica (LocalRealtimeEmitter). Started by
 * `configureRealtime` on a duplicate of the realtime client, so the same shutdown deadline closes
 * it (RedisConnectionLifecycle).
 *
 * Fire and forget, like every realtime emit: nothing is acknowledged, an invalid message is logged
 * and dropped, and one that arrives while Redis is unreachable is never seen.
 */
@Injectable()
export class RealtimeRelaySubscriber {
  private readonly logger = new Logger(RealtimeRelaySubscriber.name);

  constructor(private readonly emitter: LocalRealtimeEmitter) {}

  /** Subscribes `client` (a fresh duplicate, not yet connected) to `rt:relay`. */
  async start(client: RedisClientType): Promise<void> {
    client.on('error', (error: Error) => {
      this.logger.error(`Relay subscriber Redis error: ${error.message}`);
    });
    await client.connect();
    await client.subscribe(RT_RELAY_CHANNEL, (raw: string) => {
      void this.handle(raw);
    });
    this.logger.log(`Subscribed to ${RT_RELAY_CHANNEL}`);
  }

  /** Validates one message and emits it locally. Never throws. */
  async handle(raw: string): Promise<void> {
    const parsed = parseRelayMessage(raw);
    if (!parsed.ok) {
      this.logger.warn(`Dropped a ${RT_RELAY_CHANNEL} message: ${parsed.reason}`);
      return;
    }
    const message = parsed.message;
    let eventName = 'unknown';
    try {
      if ('action' in message) {
        this.emitter.disconnectLocalSession(message.sessionId);
        return;
      }
      const { target, event, payload } = message;
      eventName = event;
      if ('room' in target) {
        this.emitter.emitLocal(target.room, event, payload);
      } else if ('projectId' in target) {
        await this.emitter.emitLocalToTaskReaders(target, event, payload);
      } else if ('people' in target) {
        await this.emitter.emitLocalToPeople(target.people, event, payload);
      } else {
        await this.emitter.emitLocalToChannel(target.channelId, event, payload);
      }
    } catch (error) {
      this.logger.error(
        `Failed to emit relayed ${eventName}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}

import type { RedisOptions } from 'bullmq';

/** Which side of the queues a process is (STACK §3): the api only enqueues, the worker processes. */
export type QueueRole = 'producer' | 'worker';

/**
 * BullMQ's Redis connection for one process. BullMQ hands `url` and the rest to ioredis (ioredis
 * reads the database, credentials and `rediss://` TLS from the URL). The name (CLIENT SETNAME)
 * shows in `CLIENT LIST` which process holds a connection.
 *
 * - producer (the api): the offline queue is off, so `add()` fails at once while Redis is
 *   unreachable instead of holding the HTTP request until a reconnect. That holds once the queue
 *   has connected: a queue created while Redis is down waits for its first `ready`.
 * - worker: the offline queue stays on and BullMQ itself sets `maxRetriesPerRequest: null` on its
 *   Worker connections (it warns if that is overridden), so a Redis outage pauses the worker
 *   instead of breaking its blocking commands. https://docs.bullmq.io/guide/going-to-production
 */
export function queueConnection(
  redisUrl: string,
  role: QueueRole,
  connectionName: string,
): RedisOptions {
  return {
    url: redisUrl,
    connectionName,
    ...(role === 'producer' ? { enableOfflineQueue: false } : {}),
  };
}

import type { Queue } from 'bullmq';

/**
 * Makes `queue.close()` never fail on a lost Redis. @nestjs/bullmq closes every queue in
 * `onApplicationShutdown` with `close()`, which sends QUIT. The api's connection has the offline
 * queue off (queue-connection.ts), so once Redis has gone away ioredis rejects QUIT at once
 * ("Stream isn't writeable…"), and BullMQ 6 passes that on without disconnecting: `app.close()`
 * would fail and the client would keep reconnecting. So a failed close falls back to dropping the
 * socket (`disconnect()` on the raw client, which also stops the reconnects); a close while Redis is
 * up stays the regular QUIT.
 */
export function disconnectWhenCloseFails(queue: Queue, onFailure: (error: unknown) => void): void {
  const close = queue.close.bind(queue);
  queue.close = async (): Promise<void> => {
    try {
      await close();
    } catch (error) {
      onFailure(error);
      const client = await queue.getBackend().client;
      client.disconnect();
    }
  };
}

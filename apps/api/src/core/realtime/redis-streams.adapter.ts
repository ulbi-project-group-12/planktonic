import type { INestApplicationContext } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-streams-adapter';
import type { RedisClientType } from 'redis';
import type { Server, ServerOptions } from 'socket.io';
import type { StreamLapWatch } from './stream-lap-watch.js';

/**
 * How long one XREAD blocks. The adapter closes its read connection only after the current
 * XREAD returns, so this bounds how long that connection outlives `app.close()`.
 */
export const STREAM_BLOCK_TIME_MS = 2_000;

/** The Redis key of the stream (the adapter's default, written out: StreamLapWatch reads it too). */
export const STREAM_NAME = 'socket.io';

/**
 * How many entries the stream keeps, about: every XADD trims with `MAXLEN ~`, whole stream nodes
 * only. An entry names every live session of a channel's readers, so it can be tens of kilobytes
 * and this bounds the stream's memory (ADR-0006, amendment of UL-906). A replica further behind
 * than this loses entries, see StreamLapWatch.
 */
export const STREAM_MAX_LEN = 1_000;

/** Entries per XREAD. StreamLapWatch needs a lapped reader's batch to be full: keep it well below. */
export const STREAM_READ_COUNT = 100;

/**
 * Closing all sockets of a replica brings all its clients back at once, each with its catch-up
 * over REST. So they are closed in steps: at least this many every DROP_STEP_MS, and all of them
 * within DROP_MAX_STEPS steps (10 s): 500 sockets make 50 clients a second.
 */
export const DROP_MIN_PER_STEP = 5;
export const DROP_STEP_MS = 100;
export const DROP_MAX_STEPS = 100;

export class RedisStreamsAdapter extends IoAdapter {
  private streamsAdapter?: ReturnType<typeof createAdapter>;

  constructor(
    app: INestApplicationContext,
    private readonly redisClient: RedisClientType,
    private readonly lapWatch?: Pick<StreamLapWatch, 'onLapped'>,
  ) {
    super(app);
  }

  override createIOServer(port: number, options?: Partial<ServerOptions>): Server {
    // Connection State Recovery stays off: reconnect catch-up goes through REST (architecture §4.4).
    const serverOptions = { ...options };
    delete serverOptions.connectionStateRecovery;
    const server = super.createIOServer(port, serverOptions as ServerOptions);

    if (!this.streamsAdapter) {
      this.streamsAdapter = createAdapter(this.redisClient, {
        streamName: STREAM_NAME,
        maxLen: STREAM_MAX_LEN,
        readCount: STREAM_READ_COUNT,
        blockTimeInMs: STREAM_BLOCK_TIME_MS,
      });
      this.lapWatch?.onLapped(() => {
        const ids = [...server.of('/').sockets.keys()];
        return () => {
          dropSockets(server, ids);
        };
      });
    }
    server.adapter(this.streamsAdapter);
    return server;
  }
}

/**
 * Closes the given sockets of this process, in steps. `disconnect(true)` says goodbye first, so
 * the web client sees `io server disconnect` and connects again by itself (its `socket.ts`), and
 * so do the native apps. A socket that has gone meanwhile is skipped.
 */
function dropSockets(server: Server, ids: readonly string[]): void {
  const perStep = Math.max(DROP_MIN_PER_STEP, Math.ceil(ids.length / DROP_MAX_STEPS));
  const step = (from: number): void => {
    for (const id of ids.slice(from, from + perStep)) {
      server.of('/').sockets.get(id)?.disconnect(true);
    }
    if (from + perStep >= ids.length) return;
    setTimeout(step, DROP_STEP_MS, from + perStep).unref();
  };
  step(0);
}

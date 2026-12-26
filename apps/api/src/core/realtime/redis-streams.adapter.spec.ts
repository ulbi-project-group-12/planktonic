import type { INestApplicationContext } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-streams-adapter';
import type { RedisClientType } from 'redis';
import type { Server, ServerOptions } from 'socket.io';
import { afterEach, expect, it, vi } from 'vitest';
import {
  DROP_MAX_STEPS,
  DROP_MIN_PER_STEP,
  DROP_STEP_MS,
  RedisStreamsAdapter,
  STREAM_BLOCK_TIME_MS,
} from './redis-streams.adapter.js';
import type { PrepareDrop } from './stream-lap-watch.js';

vi.mock('@socket.io/redis-streams-adapter', () => ({ createAdapter: vi.fn(() => vi.fn()) }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('does not create the Streams factory or duplicate Redis clients in the constructor', () => {
  const redisClient = { duplicate: vi.fn() };

  new RedisStreamsAdapter({} as INestApplicationContext, redisClient as unknown as RedisClientType);

  expect(createAdapter).not.toHaveBeenCalled();
  expect(redisClient.duplicate).not.toHaveBeenCalled();
});

it('creates the factory after the server and reuses it for subsequent servers', () => {
  const firstServer = { adapter: vi.fn() };
  const secondServer = { adapter: vi.fn() };
  const createServer = vi
    .spyOn(IoAdapter.prototype, 'createIOServer')
    .mockImplementationOnce(() => {
      expect(createAdapter).not.toHaveBeenCalled();
      return firstServer as unknown as Server;
    })
    .mockReturnValueOnce(secondServer as unknown as Server);
  const redisClient = {} as RedisClientType;
  const adapter = new RedisStreamsAdapter({} as INestApplicationContext, redisClient);

  expect(adapter.createIOServer(0)).toBe(firstServer);
  expect(createAdapter).toHaveBeenCalledExactlyOnceWith(redisClient, {
    streamName: 'socket.io',
    maxLen: 1_000,
    readCount: 100,
    blockTimeInMs: STREAM_BLOCK_TIME_MS,
  });
  const factory: unknown = vi.mocked(createAdapter).mock.results[0]?.value;
  expect(firstServer.adapter).toHaveBeenCalledExactlyOnceWith(factory);
  expect(adapter.createIOServer(0)).toBe(secondServer);
  expect(createServer).toHaveBeenCalledTimes(2);
  expect(createAdapter).toHaveBeenCalledTimes(1);
  expect(secondServer.adapter).toHaveBeenCalledExactlyOnceWith(factory);
});

it('does not create the factory when Socket.IO server creation fails', () => {
  const error = new Error('server creation failed');
  vi.spyOn(IoAdapter.prototype, 'createIOServer').mockImplementationOnce(() => {
    throw error;
  });
  const adapter = new RedisStreamsAdapter({} as INestApplicationContext, {} as RedisClientType);

  expect(() => adapter.createIOServer(0)).toThrow(error);
  expect(createAdapter).not.toHaveBeenCalled();
});

it('removes explicitly requested connection state recovery without mutating caller options', () => {
  const server = { adapter: vi.fn() };
  const create = vi
    .spyOn(IoAdapter.prototype, 'createIOServer')
    .mockReturnValue(server as unknown as Server);
  const adapter = new RedisStreamsAdapter({} as INestApplicationContext, {} as RedisClientType);
  const options: Partial<ServerOptions> = {
    path: '/socket.io',
    connectionStateRecovery: { maxDisconnectionDuration: 60_000 },
  };

  expect(adapter.createIOServer(0, options)).toBe(server);
  expect(create).toHaveBeenCalledWith(0, { path: '/socket.io' });
  expect(options.connectionStateRecovery).toEqual({ maxDisconnectionDuration: 60_000 });
  expect(server.adapter).toHaveBeenCalledOnce();
});

/** A server with `count` open sockets, and the drop the adapter gives the lap watch. */
function lappedServer(count: number) {
  const sockets = new Map<string, { disconnect: ReturnType<typeof vi.fn> }>();
  const open = (id: string) => {
    const socket = { disconnect: vi.fn(() => sockets.delete(id)) };
    sockets.set(id, socket);
    return socket;
  };
  const opened = Array.from({ length: count }, (_, index) => open(`socket-${String(index)}`));
  const server = { adapter: vi.fn(), of: vi.fn(() => ({ sockets })) };
  vi.spyOn(IoAdapter.prototype, 'createIOServer').mockReturnValue(server as unknown as Server);
  const onLapped = vi.fn<(prepareDrop: PrepareDrop) => void>();
  const adapter = new RedisStreamsAdapter({} as INestApplicationContext, {} as RedisClientType, {
    onLapped,
  });
  adapter.createIOServer(0);
  adapter.createIOServer(0);
  expect(onLapped).toHaveBeenCalledOnce();
  return { sockets, open, opened, server, prepareDrop: onLapped.mock.calls[0]![0] };
}

it('closes the sockets open at the lap, and none that connected later', () => {
  const { sockets, open, opened, server, prepareDrop } = lappedServer(2);

  const drop = prepareDrop();
  const later = open('later');
  expect(opened[0]!.disconnect).not.toHaveBeenCalled();
  drop();

  for (const socket of opened) expect(socket.disconnect).toHaveBeenCalledExactlyOnceWith(true);
  expect(later.disconnect).not.toHaveBeenCalled();
  expect([...sockets.keys()]).toEqual(['later']);
  // Only this process's own socket map: nothing is published to the other replica.
  expect(server.of).toHaveBeenCalledWith('/');
});

it.each([
  { count: 20, perStep: DROP_MIN_PER_STEP },
  { count: 500, perStep: 5 },
  { count: 2_000, perStep: 20 },
])('spreads the drop of $count sockets, $perStep at a time', ({ count, perStep }) => {
  vi.useFakeTimers();
  const { sockets, prepareDrop } = lappedServer(count);

  prepareDrop()();
  expect(sockets.size).toBe(count - perStep);
  vi.advanceTimersByTime(DROP_STEP_MS);
  expect(sockets.size).toBe(count - 2 * perStep);
  vi.advanceTimersByTime(DROP_STEP_MS * DROP_MAX_STEPS);

  expect(sockets.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not keep the process alive for the rest of a drop', () => {
  vi.useFakeTimers();
  const { prepareDrop } = lappedServer(DROP_MIN_PER_STEP + 1);
  const setTimer = vi.spyOn(globalThis, 'setTimeout');

  prepareDrop()();

  expect(setTimer).toHaveBeenCalledOnce();
  expect((setTimer.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(false);
});

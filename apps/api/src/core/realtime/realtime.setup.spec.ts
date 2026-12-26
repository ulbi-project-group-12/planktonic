import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INSTANCE_ID } from '../instance/instance-id.provider.js';
import { configureRealtime } from './realtime.setup.js';
import { RealtimeRelaySubscriber } from './realtime-relay.subscriber.js';
import { RedisStreamsAdapter } from './redis-streams.adapter.js';
import { RedisConnectionLifecycle } from './redis-connection.lifecycle.js';
import { StreamLapWatch } from './stream-lap-watch.js';

const { client, createAdapter, createClient } = vi.hoisted(() => ({
  client: {
    on: vi.fn(),
    connect: vi.fn(),
    destroy: vi.fn(),
    duplicate: vi.fn(),
    isOpen: true,
  },
  createAdapter: vi.fn(() => vi.fn()),
  createClient: vi.fn(),
}));

vi.mock('redis', () => ({ createClient }));
vi.mock('@socket.io/redis-streams-adapter', () => ({ createAdapter }));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

beforeEach(() => {
  createClient.mockReturnValue(client);
  // configureRealtime wraps duplicate() on the shared mock; start every test from a fresh one.
  client.duplicate = vi.fn();
});

function testApp() {
  const lifecycle = new RedisConnectionLifecycle();
  const register = vi.spyOn(lifecycle, 'register');
  const track = vi.spyOn(lifecycle, 'track');
  const lapWatch = { watch: vi.fn(), onLapped: vi.fn() };
  const useWebSocketAdapter = vi.fn();
  const config = new ConfigService({ REDIS_URL: 'redis://127.0.0.1:6379' });
  const subscriber = { start: vi.fn(() => Promise.resolve()) };
  const app = {
    get: (provider: unknown) =>
      provider === ConfigService
        ? config
        : provider === INSTANCE_ID
          ? 'test-api-1'
          : provider === RealtimeRelaySubscriber
            ? subscriber
            : provider === StreamLapWatch
              ? lapWatch
              : lifecycle,
    useWebSocketAdapter,
  } as unknown as INestApplication;
  return { app, register, track, useWebSocketAdapter, subscriber, lapWatch };
}

describe('configureRealtime', () => {
  it('installs the adapter and registers cleanup after connecting', async () => {
    vi.useFakeTimers();
    client.connect.mockResolvedValueOnce(undefined);
    const { app, register, useWebSocketAdapter, subscriber } = testApp();

    await configureRealtime(app);

    // The worker's relay (UL-259) is subscribed on a connection of its own.
    expect(subscriber.start).toHaveBeenCalledOnce();

    expect(createClient).toHaveBeenCalledExactlyOnceWith({
      url: 'redis://127.0.0.1:6379',
      name: 'api:test-api-1',
      disableOfflineQueue: true,
    });
    expect(client.connect).toHaveBeenCalledOnce();
    expect(createAdapter).not.toHaveBeenCalled();
    expect(useWebSocketAdapter).toHaveBeenCalledOnce();
    expect(useWebSocketAdapter).toHaveBeenCalledWith(expect.any(RedisStreamsAdapter));
    expect(register).toHaveBeenCalledWith(client);
    expect(client.destroy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds startup retries and destroys the pending connection', async () => {
    vi.useFakeTimers();
    client.connect.mockImplementationOnce(() => new Promise(() => {}));
    const { app, register, useWebSocketAdapter } = testApp();
    const failure = expect(configureRealtime(app)).rejects.toThrow(
      'Redis startup connection timed out',
    );

    await vi.advanceTimersByTimeAsync(10_000);
    await failure;

    expect(client.destroy).toHaveBeenCalledOnce();
    expect(register).not.toHaveBeenCalled();
    expect(useWebSocketAdapter).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up immediately if connecting rejects', async () => {
    vi.useFakeTimers();
    client.connect.mockRejectedValueOnce(new Error('connection failed'));
    const { app, register } = testApp();

    await expect(configureRealtime(app)).rejects.toThrow('connection failed');

    expect(client.destroy).toHaveBeenCalledOnce();
    expect(register).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('routes the adapter duplicates through the lifecycle and the lap watch', async () => {
    const originalDuplicate = client.duplicate;
    const copy = { isOpen: true, destroy: vi.fn() };
    originalDuplicate.mockReturnValueOnce(copy);
    client.connect.mockResolvedValueOnce(undefined);
    const { app, track, subscriber, lapWatch } = testApp();

    await configureRealtime(app);

    // The first copy is the relay subscriber's (UL-259); the adapter's come when it starts.
    expect(subscriber.start).toHaveBeenCalledExactlyOnceWith(copy);
    // The copies (the adapter's XREAD and sub connections, the relay) keep the offline queue.
    expect(originalDuplicate).toHaveBeenCalledExactlyOnceWith({ disableOfflineQueue: false });
    expect(track).toHaveBeenCalledExactlyOnceWith(copy);
    expect(lapWatch.watch).toHaveBeenCalledExactlyOnceWith(copy);
  });

  it('bounds the relay subscription by the same startup deadline', async () => {
    vi.useFakeTimers();
    client.connect.mockResolvedValueOnce(undefined);
    const { app, subscriber } = testApp();
    subscriber.start.mockImplementationOnce(() => new Promise(() => {}));
    const failure = expect(configureRealtime(app)).rejects.toThrow(
      'Redis startup connection timed out',
    );

    await vi.advanceTimersByTimeAsync(10_000);
    await failure;

    expect(client.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

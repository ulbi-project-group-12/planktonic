import { CHANNEL_CHANGED_EVENT, ChannelChangedEvent, PRESENCE_CHANGED_EVENT } from '@app/contracts';
import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RedisRelayPublisher, type RelayClientFactory } from './redis-relay.publisher.js';
import { encodeRelayDisconnectSession, RT_RELAY_CHANNEL } from './relay-message.js';

const USER = '01936b2e-0000-7000-8000-0000000000aa';
const SESSION = '01936b2e-0000-7000-8000-0000000000cc';
const payload = ChannelChangedEvent.parse({
  workspaceSlug: 'team',
  channelId: '01936b2e-0000-7000-8000-000000000001',
});

function setup(options: { ready?: boolean; publish?: () => Promise<number> } = {}) {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const client = {
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return client;
    }),
    connect: vi.fn(() => Promise.resolve()),
    publish: vi.fn<(channel: string, message: string) => Promise<number>>(
      options.publish ?? (() => Promise.resolve(2)),
    ),
    close: vi.fn(() => Promise.resolve()),
    destroy: vi.fn(),
    isOpen: true,
    isReady: options.ready ?? true,
  };
  const emit = (event: string, ...args: unknown[]) => {
    for (const listener of listeners.get(event) ?? []) listener(...args);
  };
  const factory = vi.fn(() => client) as unknown as RelayClientFactory;
  const config = new ConfigService({ REDIS_URL: 'redis://127.0.0.1:6379/3' });
  const publisher = new RedisRelayPublisher(config as never, 'worker-1', factory);
  return { client, emit, factory, publisher };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('RedisRelayPublisher', () => {
  it('connects a named client to REDIS_URL', () => {
    const { client, factory } = setup();
    expect(factory).toHaveBeenCalledWith('redis://127.0.0.1:6379/3', 'worker:worker-1:rt-relay');
    expect(client.connect).toHaveBeenCalledOnce();
  });

  it('publishes a room event to rt:relay', () => {
    const { client, publisher } = setup();
    publisher.publish(`user:${USER}`, CHANNEL_CHANGED_EVENT, payload);
    expect(client.publish).toHaveBeenCalledWith(RT_RELAY_CHANNEL, expect.any(String));
    expect(JSON.parse(client.publish.mock.calls[0]![1])).toEqual({
      v: 1,
      target: { room: `user:${USER}` },
      event: CHANNEL_CHANGED_EVENT,
      payload,
    });
  });

  it('publishes a user-audience event once per user room (UL-237)', () => {
    const { client, publisher } = setup();
    const other = '01936b2e-0000-7000-8000-0000000000bb';
    const presence = { userId: USER, status: 'online' as const };
    publisher.publishToUsers([USER, other, USER], PRESENCE_CHANGED_EVENT, presence);
    expect(
      client.publish.mock.calls.map(([, raw]) => (JSON.parse(raw) as { target: unknown }).target),
    ).toEqual([{ room: `user:${USER}` }, { room: `user:${other}` }]);
  });

  it('publishes a channel event for the api replicas to resolve', async () => {
    const { client, publisher } = setup();
    await publisher.publishToChannel(payload.channelId, CHANNEL_CHANGED_EVENT, payload);
    expect(JSON.parse(client.publish.mock.calls[0]![1])).toMatchObject({
      target: { channelId: payload.channelId },
    });
  });

  it('publishes an event for the people of a channel as such (UL-330)', async () => {
    const { client, publisher } = setup();
    const people = { channelId: payload.channelId };
    await publisher.publishToPeople(people, CHANNEL_CHANGED_EVENT, payload);
    expect(JSON.parse(client.publish.mock.calls[0]![1])).toMatchObject({ target: { people } });
  });

  it('publishes a task event for the api replicas to resolve (UL-285)', async () => {
    const { client, publisher } = setup();
    await publisher.publishToTaskReaders(
      { projectId: '01936b2e-0000-7000-8000-0000000000bb' },
      CHANNEL_CHANGED_EVENT,
      payload,
    );
    expect(JSON.parse(client.publish.mock.calls[0]![1])).toMatchObject({
      target: { projectId: '01936b2e-0000-7000-8000-0000000000bb' },
    });
  });

  it('drops a payload that breaks the contract', () => {
    const { client, publisher } = setup();
    publisher.publish(`user:${USER}`, CHANNEL_CHANGED_EVENT, { channelId: 'x' } as never);
    expect(client.publish).not.toHaveBeenCalled();
  });

  it('drops the event while Redis is not connected', () => {
    const { client, publisher } = setup({ ready: false });
    publisher.publish(`user:${USER}`, CHANNEL_CHANGED_EVENT, payload);
    expect(client.publish).not.toHaveBeenCalled();
  });

  it('never throws when the publish fails', async () => {
    const { publisher } = setup({ publish: () => Promise.reject(new Error('down')) });
    expect(() => {
      publisher.publish(`user:${USER}`, CHANNEL_CHANGED_EVENT, payload);
    }).not.toThrow();
    await Promise.resolve();
  });

  it('publishes a session disconnect on rt:relay and drops without throwing when disconnected or failing', async () => {
    const { client, publisher } = setup();
    publisher.disconnectSession(SESSION);
    expect(client.publish).toHaveBeenCalledExactlyOnceWith(
      RT_RELAY_CHANNEL,
      encodeRelayDisconnectSession(SESSION),
    );

    const disconnected = setup({ ready: false });
    disconnected.publisher.disconnectSession(SESSION);
    expect(disconnected.client.publish).not.toHaveBeenCalled();

    const failing = setup({ publish: () => Promise.reject(new Error('down')) });
    expect(() => {
      failing.publisher.disconnectSession(SESSION);
    }).not.toThrow();
    await Promise.resolve();
  });

  it('rejects disconnectSessionNow when Redis is not ready, shutting down, or publish fails', async () => {
    const { client, publisher } = setup();
    await expect(publisher.disconnectSessionNow(SESSION)).resolves.toBeUndefined();
    expect(client.publish).toHaveBeenCalledExactlyOnceWith(
      RT_RELAY_CHANNEL,
      encodeRelayDisconnectSession(SESSION),
    );

    const disconnected = setup({ ready: false });
    await expect(disconnected.publisher.disconnectSessionNow(SESSION)).rejects.toThrow('not ready');
    expect(disconnected.client.publish).not.toHaveBeenCalled();

    const failing = setup({ publish: () => Promise.reject(new Error('temporary outage')) });
    await expect(failing.publisher.disconnectSessionNow(SESSION)).rejects.toThrow(
      'temporary outage',
    );

    await publisher.onApplicationShutdown();
    await expect(publisher.disconnectSessionNow(SESSION)).rejects.toThrow('not ready');
  });

  it('closes on shutdown, and destroys a client whose close hangs', async () => {
    const { client, publisher } = setup();
    await publisher.onApplicationShutdown();
    expect(client.close).toHaveBeenCalledOnce();
    expect(client.destroy).not.toHaveBeenCalled();

    vi.useFakeTimers();
    const hanging = setup();
    hanging.client.close.mockImplementationOnce(() => new Promise(() => {}));
    const done = hanging.publisher.onApplicationShutdown();
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(hanging.client.destroy).toHaveBeenCalledOnce();
  });
});

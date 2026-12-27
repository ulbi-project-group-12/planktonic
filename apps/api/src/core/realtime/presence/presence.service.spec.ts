import { Logger } from '@nestjs/common';
import { PRESENCE_CHANGED_EVENT, PRESENCE_OFFLINE_GRACE_MS } from '@app/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RealtimePublisher } from '../realtime-publisher.js';
import type { PresenceConnection } from './presence.connection.js';
import type { PresenceRepository } from './presence.repository.js';
import { PresenceService, type PresenceSocket } from './presence.service.js';
import type { PresenceStore } from './presence.store.js';
import {
  PRESENCE_HEARTBEAT_MS,
  PRESENCE_SETTLE_MARGIN_MS,
  PRESENCE_SWEEP_BATCH,
  PRESENCE_SWEEP_MAX_ROUNDS,
  PRESENCE_SERVICE_TIMINGS,
  PRESENCE_SWEEP_MS,
} from './presence.timings.js';

const SETTLE_AFTER_MS = PRESENCE_OFFLINE_GRACE_MS + PRESENCE_SETTLE_MARGIN_MS;

vi.mock('@sentry/nestjs', () => ({
  withScope: (callback: (scope: { setTag: () => void }) => void) => {
    callback({ setTag: () => undefined });
  },
  captureException: vi.fn(),
}));

const ADA = '019a8f00-0000-7000-8000-00000000000a';
const BOB = '019a8f00-0000-7000-8000-00000000000b';

/** `userId: null`: a socket the handshake did not admit (no `socket.data.userId`). */
function socket(id: string, userId: string | null = ADA, connected = true): PresenceSocket {
  return { id, connected, data: userId === null ? {} : { userId, present: true } };
}

function setup() {
  const store = {
    touch: vi.fn<PresenceStore['touch']>().mockResolvedValue(false),
    release: vi.fn<PresenceStore['release']>().mockResolvedValue(null),
    settle: vi.fn<PresenceStore['settle']>().mockResolvedValue(false),
    online: vi.fn<PresenceStore['online']>().mockResolvedValue([]),
    due: vi.fn<PresenceStore['due']>().mockResolvedValue([]),
    sweep: vi.fn<PresenceStore['sweep']>().mockResolvedValue(false),
  };
  const connection = {
    run: vi.fn((operation: (store: PresenceStore) => Promise<unknown>) =>
      operation(store as unknown as PresenceStore),
    ),
  };
  const listAudience = vi.fn<PresenceRepository['listAudience']>().mockResolvedValue([BOB]);
  const publishToUsers = vi.fn<RealtimePublisher['publishToUsers']>();
  const service = new PresenceService(
    connection as unknown as PresenceConnection,
    { listAudience } as unknown as PresenceRepository,
    { publishToUsers } as unknown as RealtimePublisher,
    PRESENCE_SERVICE_TIMINGS,
  );
  return { service, store, connection, listAudience, publishToUsers };
}

describe('PresenceService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('announces online to the audience and the user when the first socket opens', async () => {
    const { service, store, publishToUsers, listAudience } = setup();
    store.touch.mockResolvedValue(true);

    await service.connected(socket('s1'));

    expect(store.touch).toHaveBeenCalledExactlyOnceWith(ADA, 's1');
    expect(listAudience).toHaveBeenCalledExactlyOnceWith(ADA);
    expect(publishToUsers).toHaveBeenCalledExactlyOnceWith([BOB, ADA], PRESENCE_CHANGED_EVENT, {
      userId: ADA,
      status: 'online',
    });
  });

  it('announces nothing for a socket of a user who is online already', async () => {
    const { service, publishToUsers } = setup();
    await service.connected(socket('s2'));
    expect(publishToUsers).not.toHaveBeenCalled();
  });

  it('ignores a socket the handshake did not admit', async () => {
    const { service, connection } = setup();
    await service.connected(socket('s1', null));
    await service.disconnected(socket('s1', null));
    expect(connection.run).not.toHaveBeenCalled();
  });

  it('ignores an impersonation socket: it is an admin, not the user (ADR-0007 §7.5)', async () => {
    const { service, store, publishToUsers } = setup();
    store.touch.mockResolvedValue(true);
    store.release.mockResolvedValue(1);
    const admin: PresenceSocket = {
      id: 's1',
      connected: true,
      data: { userId: ADA, impersonating: true, present: true },
    };
    service.startHeartbeat(() => [admin].values());

    await service.connected(admin);
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS);
    await service.disconnected(admin);
    await vi.advanceTimersByTimeAsync(SETTLE_AFTER_MS);

    expect(store.touch).not.toHaveBeenCalled();
    expect(store.release).not.toHaveBeenCalled();
    expect(publishToUsers).not.toHaveBeenCalled();
  });

  it('settles only after the grace period when the last socket closes', async () => {
    const { service, store, publishToUsers } = setup();
    store.release.mockResolvedValue(Date.now() + PRESENCE_OFFLINE_GRACE_MS);
    store.settle.mockResolvedValue(true);

    await service.disconnected(socket('s1'));
    await vi.advanceTimersByTimeAsync(SETTLE_AFTER_MS - 1);
    expect(store.settle).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(store.settle).toHaveBeenCalledExactlyOnceWith(ADA);
    expect(publishToUsers).toHaveBeenCalledExactlyOnceWith([BOB, ADA], PRESENCE_CHANGED_EVENT, {
      userId: ADA,
      status: 'offline',
    });
  });

  it('announces nothing when Redis says a socket came back before the deadline', async () => {
    const { service, store, publishToUsers } = setup();
    store.release.mockResolvedValue(Date.now() + PRESENCE_OFFLINE_GRACE_MS);

    await service.disconnected(socket('s1'));
    await vi.advanceTimersByTimeAsync(SETTLE_AFTER_MS);

    expect(store.settle).toHaveBeenCalledOnce();
    expect(publishToUsers).not.toHaveBeenCalled();
  });

  it('starts no timer while the user has another live socket', async () => {
    const { service, store } = setup();
    await service.disconnected(socket('s1'));
    await vi.advanceTimersByTimeAsync(PRESENCE_OFFLINE_GRACE_MS * 2);
    expect(store.settle).not.toHaveBeenCalled();
  });

  it('keeps one pending check per user: a later close on this replica replaces it', async () => {
    const { service, store } = setup();
    store.release.mockResolvedValue(1);

    await service.disconnected(socket('s1'));
    await vi.advanceTimersByTimeAsync(PRESENCE_OFFLINE_GRACE_MS / 2);
    await service.disconnected(socket('s2'));
    await vi.advanceTimersByTimeAsync(SETTLE_AFTER_MS);

    expect(store.settle).toHaveBeenCalledOnce();
  });

  it('refreshes only the sockets the gateway tracks', async () => {
    const { service, store } = setup();
    const untracked: PresenceSocket = { id: 's9', connected: true, data: { userId: ADA } };
    service.startHeartbeat(() => [untracked].values());

    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS);

    expect(store.touch).not.toHaveBeenCalled();
  });

  it('refreshes the live sockets of this replica on every heartbeat', async () => {
    const { service, store } = setup();
    const sockets = [
      socket('s1'),
      socket('s2', BOB),
      socket('gone', ADA, false),
      socket('anon', null),
    ];
    service.startHeartbeat(() => sockets.values());

    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS);

    expect(store.touch.mock.calls).toEqual([
      [ADA, 's1'],
      [BOB, 's2'],
    ]);
  });

  it('sweeps on its own schedule once started', async () => {
    const { service, store } = setup();
    service.startHeartbeat(() => [].values());

    await vi.advanceTimersByTimeAsync(PRESENCE_SWEEP_MS);

    expect(store.due).toHaveBeenCalledExactlyOnceWith(PRESENCE_SWEEP_BATCH);
  });

  it('announces offline only for the due users the store takes offline', async () => {
    const { service, store, publishToUsers } = setup();
    store.due.mockResolvedValue([ADA, BOB]);
    store.sweep.mockImplementation((userId) => Promise.resolve(userId === ADA));

    await expect(service.sweep()).resolves.toBe(1);

    expect(store.sweep.mock.calls).toEqual([[ADA], [BOB]]);
    expect(publishToUsers).toHaveBeenCalledExactlyOnceWith([BOB, ADA], PRESENCE_CHANGED_EVENT, {
      userId: ADA,
      status: 'offline',
    });
  });

  it('reads the index again while batches come back full', async () => {
    const { service, store } = setup();
    const full = Array.from(
      { length: PRESENCE_SWEEP_BATCH },
      (_, index) => `user-${String(index)}`,
    );
    store.due.mockResolvedValueOnce(full).mockResolvedValueOnce([ADA]);
    store.sweep.mockResolvedValue(true);

    await expect(service.sweep()).resolves.toBe(PRESENCE_SWEEP_BATCH + 1);

    expect(store.due).toHaveBeenCalledTimes(2);
  });

  it('stops reading when a full batch takes nobody offline, and after the round limit', async () => {
    const { service, store } = setup();
    const full = Array.from(
      { length: PRESENCE_SWEEP_BATCH },
      (_, index) => `user-${String(index)}`,
    );
    store.due.mockResolvedValue(full);
    store.sweep.mockResolvedValue(false);

    await service.sweep();
    expect(store.due).toHaveBeenCalledOnce();

    store.due.mockClear();
    store.sweep.mockResolvedValue(true);
    await service.sweep();
    expect(store.due).toHaveBeenCalledTimes(PRESENCE_SWEEP_MAX_ROUNDS);
  });

  it('runs one sweep at a time on a replica', async () => {
    const { service, store } = setup();
    let release!: (users: string[]) => void;
    store.due.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));

    const first = service.sweep();
    await expect(service.sweep()).resolves.toBe(0);
    release([]);
    await first;

    expect(store.due).toHaveBeenCalledOnce();
  });

  it('keeps sweeping the other users when one of them fails', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { service, store } = setup();
    store.due.mockResolvedValue([ADA, BOB]);
    store.sweep.mockRejectedValueOnce(new Error('redis blip')).mockResolvedValueOnce(true);

    await expect(service.sweep()).resolves.toBe(1);
  });

  it('logs a failed sweep instead of rejecting', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { service, store } = setup();
    store.due.mockRejectedValue(new Error('redis down'));

    await expect(service.sweep()).resolves.toBe(0);
  });

  it('clears its timers on shutdown, so a stopped replica announces nothing', async () => {
    const { service, store } = setup();
    store.release.mockResolvedValue(1);
    service.startHeartbeat(() => [socket('s1')].values());

    await service.disconnected(socket('s1'));
    service.onApplicationShutdown();
    await vi.advanceTimersByTimeAsync(PRESENCE_HEARTBEAT_MS * 2);

    expect(store.settle).not.toHaveBeenCalled();
    expect(store.touch).not.toHaveBeenCalled();
    expect(store.due).not.toHaveBeenCalled();
  });

  it('logs a Redis failure instead of throwing into the socket lifecycle', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { service, store } = setup();
    store.touch.mockRejectedValue(new Error('redis down'));

    await expect(service.connected(socket('s1'))).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      `Failed to record socket s1 of user ${ADA}`,
      expect.stringContaining('redis down'),
    );
  });

  it('reads the snapshot through the store and lets a failure reach the caller', async () => {
    const { service, store } = setup();
    store.online.mockResolvedValueOnce([ADA]).mockRejectedValueOnce(new Error('redis down'));

    await expect(service.online([ADA, BOB])).resolves.toEqual([ADA]);
    await expect(service.online([ADA])).rejects.toThrow('redis down');
  });
});

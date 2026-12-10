import { ConnectionState, type Room, RoomEvent, Track } from 'livekit-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/shared/api';
import { createVoiceRoomStore, type VoiceRoomDeps } from './voice-room-store';

type Listener = (...args: unknown[]) => void;

/** The part of a LiveKit `Room` the store uses, driven by the test. */
class FakeRoom {
  listeners = new Map<string, Listener[]>();
  canPlaybackAudio = true;
  connect = vi.fn<(url: string, token: string) => Promise<void>>(() => Promise.resolve());
  disconnect = vi.fn<(stopTracks?: boolean) => Promise<void>>(() => Promise.resolve());
  startAudio = vi.fn(() => {
    this.canPlaybackAudio = true;
    return Promise.resolve();
  });
  localParticipant = {
    setMicrophoneEnabled: vi.fn<(enabled: boolean) => Promise<undefined>>(() =>
      Promise.resolve(undefined),
    ),
  };

  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  emit(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
}

/** A remote track whose `attach` hands out one audio element and `detach` takes it back. */
function remoteTrack(kind: Track.Kind) {
  const element = document.createElement('audio');
  return {
    kind,
    element,
    attach: vi.fn(() => element),
    detach: vi.fn(() => [element]),
  };
}

function setup(
  overrides: Partial<VoiceRoomDeps> = {},
  prepareRoom: (room: FakeRoom) => void = () => {},
) {
  const rooms: FakeRoom[] = [];
  const container = document.createElement('div');
  const fetchToken = vi.fn((_slug: string, channelId: string) =>
    Promise.resolve({ url: 'wss://livekit.example.test', token: `token-${channelId}` }),
  );
  const store = createVoiceRoomStore({
    createRoom: () => {
      const room = new FakeRoom();
      prepareRoom(room);
      rooms.push(room);
      return room as unknown as Room;
    },
    fetchToken,
    audioContainer: () => container,
    ...overrides,
  });
  return { store, rooms, container, fetchToken };
}

describe('voice room store', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('joins with a fresh token and publishes the microphone', async () => {
    const { store, rooms, fetchToken } = setup();

    await store.getState().join('acme', 'c1');

    expect(fetchToken).toHaveBeenCalledWith('acme', 'c1');
    expect(rooms).toHaveLength(1);
    expect(rooms[0]!.connect).toHaveBeenCalledWith('wss://livekit.example.test', 'token-c1');
    expect(rooms[0]!.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true);
    expect(store.getState()).toMatchObject({
      status: 'connected',
      workspaceSlug: 'acme',
      channelId: 'c1',
      micEnabled: true,
      error: null,
    });
  });

  it('mutes and unmutes the published track instead of unpublishing it', async () => {
    const { store, rooms } = setup();
    await store.getState().join('acme', 'c1');
    const mic = rooms[0]!.localParticipant.setMicrophoneEnabled;

    await store.getState().toggleMic();
    expect(mic).toHaveBeenLastCalledWith(false);
    expect(store.getState().micEnabled).toBe(false);

    await store.getState().toggleMic();
    expect(mic).toHaveBeenLastCalledWith(true);
    expect(store.getState().micEnabled).toBe(true);
  });

  it('leaves with stopTracks so the browser releases the microphone', async () => {
    const { store, rooms } = setup();
    await store.getState().join('acme', 'c1');

    await store.getState().leave();

    expect(rooms[0]!.disconnect).toHaveBeenCalledWith(true);
    expect(store.getState()).toMatchObject({ status: 'idle', channelId: null, error: null });
  });

  it('plays remote audio through hidden elements and removes them on unsubscribe and leave', async () => {
    const { store, rooms, container } = setup();
    await store.getState().join('acme', 'c1');
    const first = remoteTrack(Track.Kind.Audio);
    const second = remoteTrack(Track.Kind.Audio);
    const video = remoteTrack(Track.Kind.Video);

    rooms[0]!.emit(RoomEvent.TrackSubscribed, first);
    rooms[0]!.emit(RoomEvent.TrackSubscribed, second);
    rooms[0]!.emit(RoomEvent.TrackSubscribed, video);
    expect(container.querySelectorAll('audio')).toHaveLength(2);
    expect(first.element.hidden).toBe(true);
    expect(video.attach).not.toHaveBeenCalled();

    rooms[0]!.emit(RoomEvent.TrackUnsubscribed, first);
    expect(container.contains(first.element)).toBe(false);

    await store.getState().leave();
    expect(container.querySelectorAll('audio')).toHaveLength(0);
  });

  it('moves the call when joining another channel', async () => {
    const { store, rooms } = setup();
    await store.getState().join('acme', 'c1');

    await store.getState().join('acme', 'c2');

    expect(rooms).toHaveLength(2);
    expect(rooms[0]!.disconnect).toHaveBeenCalledWith(true);
    expect(store.getState()).toMatchObject({ status: 'connected', channelId: 'c2' });
  });

  it('does nothing when joining the channel it is already in', async () => {
    const { store, rooms, fetchToken } = setup();
    await store.getState().join('acme', 'c1');

    await store.getState().join('acme', 'c1');

    expect(fetchToken).toHaveBeenCalledTimes(1);
    expect(rooms).toHaveLength(1);
  });

  it.each([
    [503, 'notConfigured'],
    [403, 'noAccess'],
    [404, 'noAccess'],
    [500, 'tokenFailed'],
  ] as const)('maps a %i token answer to %s and stays idle', async (status, error) => {
    const { store, rooms } = setup({
      fetchToken: vi.fn(() => Promise.reject(new ApiError(status, undefined))),
    });

    await store.getState().join('acme', 'c1');

    expect(rooms).toHaveLength(0);
    expect(store.getState()).toMatchObject({ status: 'idle', channelId: null, error });
  });

  it('reports a refused LiveKit connection and closes the room', async () => {
    const { store, rooms } = setup({}, (room) => {
      room.connect.mockRejectedValueOnce(new Error('could not establish signal connection'));
    });

    await store.getState().join('acme', 'c1');

    expect(rooms[0]!.disconnect).toHaveBeenCalledWith(true);
    expect(store.getState()).toMatchObject({ status: 'idle', error: 'connectFailed' });
  });

  it('stays in the room to listen when the microphone is refused', async () => {
    const { store } = setup({}, (room) => {
      room.localParticipant.setMicrophoneEnabled.mockRejectedValue(
        new DOMException('Permission denied', 'NotAllowedError'),
      );
    });

    await store.getState().join('acme', 'c1');

    expect(store.getState()).toMatchObject({
      status: 'connected',
      micEnabled: false,
      error: 'micUnavailable',
    });
  });

  it('drops a join that a leave overtook while the token was on its way', async () => {
    let release: (value: { url: string; token: string }) => void = () => {};
    const { store, rooms } = setup({
      fetchToken: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });

    const joining = store.getState().join('acme', 'c1');
    expect(store.getState().status).toBe('connecting');
    await store.getState().leave();
    release({ url: 'wss://livekit.example.test', token: 't' });
    await joining;

    expect(rooms).toHaveLength(0);
    expect(store.getState()).toMatchObject({ status: 'idle', error: null });
  });

  it('follows LiveKit reconnecting and ends the call when the server drops it', async () => {
    const { store, rooms } = setup();
    await store.getState().join('acme', 'c1');

    rooms[0]!.emit(RoomEvent.ConnectionStateChanged, ConnectionState.Reconnecting);
    expect(store.getState().status).toBe('reconnecting');
    rooms[0]!.emit(RoomEvent.ConnectionStateChanged, ConnectionState.Connected);
    expect(store.getState().status).toBe('connected');

    rooms[0]!.emit(RoomEvent.Disconnected);
    expect(store.getState()).toMatchObject({ status: 'idle', error: 'dropped' });
  });

  it('ignores the Disconnected event of its own leave', async () => {
    const { store, rooms } = setup();
    await store.getState().join('acme', 'c1');

    await store.getState().leave();
    rooms[0]!.emit(RoomEvent.Disconnected);

    expect(store.getState().error).toBeNull();
  });

  it('tracks blocked playback and resumes it on startAudio', async () => {
    const { store, rooms } = setup({}, (room) => {
      room.canPlaybackAudio = false;
    });

    await store.getState().join('acme', 'c1');
    expect(store.getState().audioBlocked).toBe(true);

    await store.getState().startAudio();
    expect(rooms[0]!.startAudio).toHaveBeenCalled();
    expect(store.getState().audioBlocked).toBe(false);
  });
});

import {
  ConnectionState,
  DisconnectReason,
  type LocalAudioTrack,
  type Room,
  RoomEvent,
  Track,
} from 'livekit-client';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/shared/api';
import { createStore } from 'zustand';
import { createVoiceRoomStore, endCallOnSessionLoss, type VoiceRoomDeps } from './voice-room-store';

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
    isScreenShareEnabled: false,
    // Like the SDK: publishing a screen track turns the flag on, unpublishing it off.
    publishTrack: vi.fn<(track: unknown) => Promise<unknown>>((track) => {
      if ((track as Partial<FakeScreenTrack>).source === Track.Source.ScreenShare) {
        this.localParticipant.isScreenShareEnabled = true;
      }
      return Promise.resolve({});
    }),
    unpublishTrack: vi.fn<(track: unknown) => Promise<unknown>>((track) => {
      if ((track as Partial<FakeScreenTrack>).source === Track.Source.ScreenShare) {
        this.localParticipant.isScreenShareEnabled = false;
      }
      return Promise.resolve(undefined);
    }),
    /** The screen picker: resolves with what `screenTracks` holds, unless a test overrides it. */
    createScreenTracks: vi.fn<(options?: unknown) => Promise<FakeScreenTrack[]>>(() =>
      Promise.resolve([fakeScreenTrack(Track.Source.ScreenShare)]),
    ),
    setScreenShareEnabled: vi.fn<(enabled: boolean) => Promise<void>>((enabled) => {
      this.localParticipant.isScreenShareEnabled = enabled;
      return Promise.resolve();
    }),
  };

  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  emit(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
}

/** The part of a screen `LocalTrack` the store uses. */
function fakeScreenTrack(source: Track.Source, readyState: MediaStreamTrackState = 'live') {
  return { source, mediaStreamTrack: { readyState }, stop: vi.fn() };
}
type FakeScreenTrack = ReturnType<typeof fakeScreenTrack>;

/** The part of a `LocalAudioTrack` the store uses. */
function fakeMic() {
  const mic = {
    isMuted: false,
    mute: vi.fn(() => {
      mic.isMuted = true;
      return Promise.resolve();
    }),
    unmute: vi.fn(() => {
      mic.isMuted = false;
      return Promise.resolve();
    }),
    stop: vi.fn(),
  };
  return mic;
}
type FakeMic = ReturnType<typeof fakeMic>;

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
  const mics: FakeMic[] = [];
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
    createMicTrack: () => {
      const mic = fakeMic();
      mics.push(mic);
      return Promise.resolve(mic as unknown as LocalAudioTrack);
    },
    audioContainer: () => container,
    ...overrides,
  });
  return { store, rooms, mics, container, fetchToken };
}

/** A microphone whose permission prompt the test answers. */
function pendingMic() {
  const mic = fakeMic();
  let grant: () => void = () => {};
  const createMicTrack = () =>
    new Promise<LocalAudioTrack>((resolve) => {
      grant = () => {
        resolve(mic as unknown as LocalAudioTrack);
      };
    });
  return {
    mic,
    createMicTrack,
    grant: () => {
      grant();
    },
  };
}

describe('voice room store', () => {
  it('joins with a fresh token and publishes the microphone', async () => {
    const { store, rooms, mics, fetchToken } = setup();

    await store.getState().join('acme', 'c1');

    expect(fetchToken).toHaveBeenCalledWith('acme', 'c1');
    expect(rooms).toHaveLength(1);
    expect(rooms[0]!.connect).toHaveBeenCalledWith('wss://livekit.example.test', 'token-c1');
    expect(rooms[0]!.localParticipant.publishTrack).toHaveBeenCalledWith(mics[0]);
    expect(store.getState()).toMatchObject({
      status: 'connected',
      workspaceSlug: 'acme',
      channelId: 'c1',
      micEnabled: true,
      error: null,
    });
  });

  it('mutes and unmutes the published track instead of unpublishing it', async () => {
    const { store, rooms, mics } = setup();
    await store.getState().join('acme', 'c1');

    await store.getState().toggleMic();
    expect(mics[0]!.mute).toHaveBeenCalledTimes(1);
    expect(store.getState().micEnabled).toBe(false);

    await store.getState().toggleMic();
    expect(mics[0]!.unmute).toHaveBeenCalledTimes(1);
    expect(store.getState().micEnabled).toBe(true);
    expect(rooms[0]!.localParticipant.publishTrack).toHaveBeenCalledTimes(1);
  });

  it('leaves with stopTracks and stops the microphone so the browser releases it', async () => {
    const { store, rooms, mics } = setup();
    await store.getState().join('acme', 'c1');

    await store.getState().leave();

    expect(rooms[0]!.disconnect).toHaveBeenCalledWith(true);
    expect(mics[0]!.stop).toHaveBeenCalled();
    expect(store.getState()).toMatchObject({ status: 'idle', channelId: null, error: null });
  });

  it('stops a microphone that arrives after Leave (permission prompt still open)', async () => {
    const pending = pendingMic();
    const { store, rooms } = setup({ createMicTrack: pending.createMicTrack });

    const joining = store.getState().join('acme', 'c1');
    await vi.waitFor(() => {
      expect(store.getState().status).toBe('connected');
    });
    await store.getState().leave();
    pending.grant();
    await joining;

    expect(pending.mic.stop).toHaveBeenCalled();
    expect(rooms[0]!.localParticipant.publishTrack).not.toHaveBeenCalled();
    expect(store.getState()).toMatchObject({ status: 'idle', micEnabled: false });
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
    const { store, rooms, mics } = setup();
    await store.getState().join('acme', 'c1');

    await store.getState().join('acme', 'c2');

    expect(rooms).toHaveLength(2);
    expect(rooms[0]!.disconnect).toHaveBeenCalledWith(true);
    expect(mics[0]!.stop).toHaveBeenCalled();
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
  ] as const)('maps a %i token answer to %s for that channel', async (status, error) => {
    const { store, rooms } = setup({
      fetchToken: vi.fn(() => Promise.reject(new ApiError(status, undefined))),
    });

    await store.getState().join('acme', 'c1');

    expect(rooms).toHaveLength(0);
    expect(store.getState()).toMatchObject({
      status: 'idle',
      channelId: null,
      error,
      errorChannelId: 'c1',
    });
  });

  it('reports a refused LiveKit connection and closes the room', async () => {
    const { store, rooms } = setup({}, (room) => {
      room.connect.mockRejectedValueOnce(new Error('could not establish signal connection'));
    });

    await store.getState().join('acme', 'c1');

    expect(rooms[0]!.disconnect).toHaveBeenCalledWith(true);
    expect(store.getState()).toMatchObject({ status: 'idle', error: 'connectFailed' });
  });

  it('stays in the room to listen when the microphone is refused, and asks again on Unmute', async () => {
    const createMicTrack = vi
      .fn<() => Promise<LocalAudioTrack>>()
      .mockRejectedValueOnce(new DOMException('Permission denied', 'NotAllowedError'))
      .mockResolvedValueOnce(fakeMic() as unknown as LocalAudioTrack);
    const { store, rooms } = setup({ createMicTrack });

    await store.getState().join('acme', 'c1');
    expect(store.getState()).toMatchObject({
      status: 'connected',
      micEnabled: false,
      error: 'micDenied',
      errorChannelId: 'c1',
    });

    await store.getState().toggleMic();
    expect(createMicTrack).toHaveBeenCalledTimes(2);
    expect(rooms[0]!.localParticipant.publishTrack).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({ micEnabled: true, error: null });
  });

  it.each([
    ['NotAllowedError', 'micDenied'],
    ['NotFoundError', 'micNotFound'],
    ['NotReadableError', 'micInUse'],
    ['AbortError', 'micUnavailable'],
  ] as const)('maps a %s from the microphone to %s', async (name, error) => {
    const { store } = setup({
      createMicTrack: () => Promise.reject(new DOMException('mic', name)),
    });

    await store.getState().join('acme', 'c1');

    expect(store.getState()).toMatchObject({ status: 'connected', micEnabled: false, error });
  });

  it('retries the microphone from a click and clears the error once it works', async () => {
    const createMicTrack = vi
      .fn<() => Promise<LocalAudioTrack>>()
      .mockRejectedValueOnce(new DOMException('no', 'NotAllowedError'))
      .mockRejectedValueOnce(new DOMException('still no', 'NotAllowedError'))
      .mockResolvedValueOnce(fakeMic() as unknown as LocalAudioTrack);
    const { store } = setup({ createMicTrack });
    await store.getState().join('acme', 'c1');

    await store.getState().retryMic();
    expect(store.getState()).toMatchObject({ micEnabled: false, error: 'micDenied' });

    await store.getState().retryMic();
    expect(store.getState()).toMatchObject({ micEnabled: true, error: null });

    // With a live microphone there is nothing to retry.
    await store.getState().retryMic();
    expect(createMicTrack).toHaveBeenCalledTimes(3);
  });

  it('asks for the microphone once when Try again and Unmute are clicked during the prompt', async () => {
    const first = pendingMic();
    const createMicTrack = vi
      .fn<() => Promise<LocalAudioTrack>>()
      .mockRejectedValueOnce(new DOMException('no', 'NotAllowedError'))
      .mockImplementationOnce(first.createMicTrack);
    const { store, rooms } = setup({ createMicTrack });
    await store.getState().join('acme', 'c1');

    const retry = store.getState().retryMic();
    const unmute = store.getState().toggleMic();
    const again = store.getState().retryMic();
    first.grant();
    await Promise.all([retry, unmute, again]);

    expect(createMicTrack).toHaveBeenCalledTimes(2);
    expect(rooms[0]!.localParticipant.publishTrack).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({ micEnabled: true, error: null });
  });

  it('keeps the error shown while a retry is pending', async () => {
    const pending = pendingMic();
    const createMicTrack = vi
      .fn<() => Promise<LocalAudioTrack>>()
      .mockRejectedValueOnce(new DOMException('no', 'NotAllowedError'))
      .mockImplementationOnce(pending.createMicTrack);
    const { store } = setup({ createMicTrack });
    await store.getState().join('acme', 'c1');

    const retry = store.getState().retryMic();
    expect(store.getState().error).toBe('micDenied');
    pending.grant();
    await retry;
    expect(store.getState().error).toBeNull();
  });

  it('treats a rejected non-error value from the microphone as unavailable', async () => {
    const { store } = setup({
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the case under test
      createMicTrack: () => Promise.reject('boom'),
    });

    await store.getState().join('acme', 'c1');

    expect(store.getState().error).toBe('micUnavailable');
  });

  it.each([
    [DisconnectReason.PARTICIPANT_REMOVED, 'removed'],
    [DisconnectReason.ROOM_DELETED, 'roomClosed'],
    [DisconnectReason.DUPLICATE_IDENTITY, 'duplicate'],
    [DisconnectReason.SERVER_SHUTDOWN, 'dropped'],
    [undefined, 'dropped'],
  ] as const)('ends the call on Disconnected(%s) with %s', async (reason, error) => {
    const { store, rooms } = setup();
    await store.getState().join('acme', 'c1');

    rooms[0]!.emit(RoomEvent.Disconnected, reason);

    expect(store.getState()).toMatchObject({ status: 'idle', error, errorChannelId: 'c1' });
  });

  it('does not show a short signal-only reconnect', async () => {
    const { store, rooms } = setup();
    await store.getState().join('acme', 'c1');

    rooms[0]!.emit(RoomEvent.ConnectionStateChanged, ConnectionState.SignalReconnecting);

    expect(store.getState().status).toBe('connected');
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
    const { store, rooms, mics } = setup();
    await store.getState().join('acme', 'c1');

    rooms[0]!.emit(RoomEvent.ConnectionStateChanged, ConnectionState.Reconnecting);
    expect(store.getState().status).toBe('reconnecting');
    rooms[0]!.emit(RoomEvent.ConnectionStateChanged, ConnectionState.Connected);
    expect(store.getState().status).toBe('connected');

    rooms[0]!.emit(RoomEvent.Disconnected);
    expect(mics[0]!.stop).toHaveBeenCalled();
    expect(store.getState()).toMatchObject({
      status: 'idle',
      error: 'dropped',
      errorChannelId: 'c1',
    });
  });

  it('keeps "dropped" when the drop happens while the microphone prompt is open', async () => {
    const pending = pendingMic();
    const { store, rooms } = setup({ createMicTrack: pending.createMicTrack });

    const joining = store.getState().join('acme', 'c1');
    await vi.waitFor(() => {
      expect(store.getState().status).toBe('connected');
    });
    rooms[0]!.emit(RoomEvent.Disconnected);
    pending.grant();
    await joining;

    expect(pending.mic.stop).toHaveBeenCalled();
    expect(store.getState()).toMatchObject({
      status: 'idle',
      micEnabled: false,
      error: 'dropped',
    });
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

  it('keeps the sound button when the browser still refuses playback', async () => {
    const { store, rooms } = setup({}, (room) => {
      room.canPlaybackAudio = false;
      room.startAudio.mockRejectedValueOnce(new DOMException('blocked', 'NotAllowedError'));
    });
    await store.getState().join('acme', 'c1');

    await expect(store.getState().startAudio()).resolves.toBeUndefined();

    expect(rooms[0]!.startAudio).toHaveBeenCalled();
    expect(store.getState().audioBlocked).toBe(true);
  });

  describe('screen sharing (UL-446)', () => {
    const denied = (message: string) => new DOMException(message, 'NotAllowedError');

    it('publishes the chosen screen with its sound and stops it on the second click', async () => {
      const { store, rooms } = setup();
      await store.getState().join('acme', 'c1');
      const participant = rooms[0]!.localParticipant;

      await store.getState().toggleScreenShare();
      expect(participant.createScreenTracks).toHaveBeenCalledWith({
        audio: true,
        selfBrowserSurface: 'exclude',
        systemAudio: 'exclude',
      });
      expect(participant.publishTrack).toHaveBeenCalledWith(
        expect.objectContaining({ source: Track.Source.ScreenShare }),
      );
      expect(store.getState()).toMatchObject({ screenSharing: true, screenPending: false });

      await store.getState().toggleScreenShare();
      expect(participant.setScreenShareEnabled).toHaveBeenCalledWith(false);
      expect(store.getState().screenSharing).toBe(false);
    });

    it('leaves no sharing state when the picker is cancelled', async () => {
      const { store } = setup({}, (room) => {
        room.localParticipant.createScreenTracks.mockRejectedValueOnce(denied('Permission denied'));
      });
      await store.getState().join('acme', 'c1');

      await store.getState().toggleScreenShare();

      expect(store.getState()).toMatchObject({
        screenSharing: false,
        screenPending: false,
        error: null,
      });
    });

    it.each([
      ['an OS-level denial', denied('Permission denied by system')],
      ['a capture that could not start', new DOMException('Could not start', 'AbortError')],
      ['a browser without screen capture', new Error('getDisplayMedia not supported')],
    ])('reports %s, and clears it on the next success', async (_case, failure) => {
      const { store, rooms } = setup({}, (room) => {
        room.localParticipant.createScreenTracks.mockRejectedValueOnce(failure);
      });
      await store.getState().join('acme', 'c1');

      await store.getState().toggleScreenShare();
      expect(store.getState()).toMatchObject({
        screenSharing: false,
        error: 'screenFailed',
        errorChannelId: 'c1',
      });

      await store.getState().toggleScreenShare();
      expect(rooms[0]!.localParticipant.isScreenShareEnabled).toBe(true);
      expect(store.getState()).toMatchObject({ screenSharing: true, error: null });
    });

    it('keeps a microphone error over a failed share', async () => {
      const { store } = setup(
        { createMicTrack: () => Promise.reject(denied('Permission denied')) },
        (room) => {
          room.localParticipant.createScreenTracks.mockRejectedValueOnce(new Error('no capture'));
        },
      );
      await store.getState().join('acme', 'c1');
      expect(store.getState().error).toBe('micDenied');

      await store.getState().toggleScreenShare();

      expect(store.getState().error).toBe('micDenied');
    });

    it('keeps a screen error when the microphone is toggled', async () => {
      const { store } = setup({}, (room) => {
        room.localParticipant.createScreenTracks.mockRejectedValueOnce(new Error('no capture'));
      });
      await store.getState().join('acme', 'c1');
      await store.getState().toggleScreenShare();

      await store.getState().toggleMic();

      expect(store.getState().error).toBe('screenFailed');
    });

    it('ignores a second click while the picker is open', async () => {
      let choose: () => void = () => {};
      const { store, rooms } = setup({}, (room) => {
        room.localParticipant.createScreenTracks.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              choose = () => {
                resolve([fakeScreenTrack(Track.Source.ScreenShare)]);
              };
            }),
        );
      });
      await store.getState().join('acme', 'c1');

      const first = store.getState().toggleScreenShare();
      expect(store.getState().screenPending).toBe(true);
      await store.getState().toggleScreenShare();
      choose();
      await first;

      expect(rooms[0]!.localParticipant.createScreenTracks).toHaveBeenCalledTimes(1);
      expect(store.getState()).toMatchObject({ screenSharing: true, screenPending: false });
    });

    it('stops a capture chosen after Leave instead of publishing it', async () => {
      let choose: () => void = () => {};
      const screen = fakeScreenTrack(Track.Source.ScreenShare);
      const { store, rooms } = setup({}, (room) => {
        room.localParticipant.createScreenTracks.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              choose = () => {
                resolve([screen]);
              };
            }),
        );
      });
      await store.getState().join('acme', 'c1');

      const sharing = store.getState().toggleScreenShare();
      await store.getState().leave();
      choose();
      await sharing;

      expect(screen.stop).toHaveBeenCalled();
      expect(rooms[0]!.localParticipant.publishTrack).not.toHaveBeenCalledWith(screen);
      expect(store.getState()).toMatchObject({ status: 'idle', screenSharing: false });
    });

    it('does not publish a capture the browser already stopped', async () => {
      const ended = fakeScreenTrack(Track.Source.ScreenShare, 'ended');
      const { store, rooms } = setup({}, (room) => {
        room.localParticipant.createScreenTracks.mockResolvedValueOnce([ended]);
      });
      await store.getState().join('acme', 'c1');

      await store.getState().toggleScreenShare();

      expect(ended.stop).toHaveBeenCalled();
      expect(rooms[0]!.localParticipant.publishTrack).not.toHaveBeenCalledWith(ended);
      expect(store.getState().screenSharing).toBe(false);
    });

    it('stops the capture and reports it when publishing fails', async () => {
      const screen = fakeScreenTrack(Track.Source.ScreenShare);
      const sound = fakeScreenTrack(Track.Source.ScreenShareAudio);
      const { store, rooms } = setup({}, (room) => {
        room.localParticipant.createScreenTracks.mockResolvedValueOnce([screen, sound]);
      });
      await store.getState().join('acme', 'c1');
      rooms[0]!.localParticipant.publishTrack.mockImplementation((track) => {
        if (track === sound) return Promise.reject(new Error('publish timed out'));
        rooms[0]!.localParticipant.isScreenShareEnabled = true;
        return Promise.resolve({});
      });

      await store.getState().toggleScreenShare();

      expect(rooms[0]!.localParticipant.unpublishTrack).toHaveBeenCalledWith(screen);
      expect(screen.stop).toHaveBeenCalled();
      expect(sound.stop).toHaveBeenCalled();
      expect(store.getState()).toMatchObject({ screenSharing: false, error: 'screenFailed' });
    });

    it("follows the room when the browser's Stop sharing ends the share", async () => {
      const { store, rooms } = setup();
      await store.getState().join('acme', 'c1');

      // Published from elsewhere (e.g. a republish after a full reconnect).
      rooms[0]!.localParticipant.isScreenShareEnabled = true;
      rooms[0]!.emit(RoomEvent.LocalTrackPublished, { source: Track.Source.ScreenShare });
      expect(store.getState().screenSharing).toBe(true);

      // The SDK unpublishes the ended track itself and emits LocalTrackUnpublished.
      rooms[0]!.localParticipant.isScreenShareEnabled = false;
      rooms[0]!.emit(RoomEvent.LocalTrackUnpublished, { source: Track.Source.ScreenShare });
      expect(store.getState().screenSharing).toBe(false);
    });

    it('does nothing outside a call', async () => {
      const { store } = setup();

      await store.getState().toggleScreenShare();

      expect(store.getState()).toMatchObject({ screenSharing: false, screenPending: false });
    });

    it('drops the sharing state on leave', async () => {
      const { store } = setup();
      await store.getState().join('acme', 'c1');
      await store.getState().toggleScreenShare();

      await store.getState().leave();

      expect(store.getState().screenSharing).toBe(false);
    });
  });
});

describe('voice room store: review fixes', () => {
  it('reports a refused connect as a failed connect, not as a dropped call', async () => {
    const { store } = setup({}, (room) => {
      // Like livekit-client 2.25: the disconnect event comes before connect() rejects.
      room.connect.mockImplementation(() => {
        room.emit(RoomEvent.Disconnected, DisconnectReason.UNKNOWN_REASON);
        return Promise.reject(new Error('could not establish signal connection'));
      });
    });

    await store.getState().join('acme', 'c1');

    expect(store.getState()).toMatchObject({ status: 'idle', error: 'connectFailed' });
  });

  it('keeps a forced reason during the connect (the same identity joined elsewhere)', async () => {
    const { store } = setup({}, (room) => {
      room.connect.mockImplementation(() => {
        room.emit(RoomEvent.Disconnected, DisconnectReason.DUPLICATE_IDENTITY);
        return Promise.reject(new Error('duplicate'));
      });
    });

    await store.getState().join('acme', 'c1');

    expect(store.getState().error).toBe('duplicate');
  });

  it('shows the microphone muted when Mute was pressed while it was being published', async () => {
    let publish: () => void = () => {};
    const { store, mics } = setup({}, (room) => {
      room.localParticipant.publishTrack.mockImplementation(
        () =>
          new Promise((resolve) => {
            publish = () => {
              resolve({});
            };
          }),
      );
    });

    const joining = store.getState().join('acme', 'c1');
    await vi.waitFor(() => {
      expect(mics).toHaveLength(1);
    });
    // Unmute, then Mute, before the publish settles.
    await store.getState().toggleMic();
    await store.getState().toggleMic();
    publish();
    await joining;

    expect(mics[0]?.isMuted).toBe(true);
    expect(store.getState().micEnabled).toBe(false);
  });

  it('drops a switch that waited for the old call when another join started meanwhile', async () => {
    const { store, rooms, fetchToken } = setup();
    await store.getState().join('acme', 'a');
    let closeA: () => void = () => {};
    rooms[0]?.disconnect.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          closeA = resolve;
        }),
    );

    const toB = store.getState().join('acme', 'b');
    const toC = store.getState().join('acme', 'c');
    await toC;
    closeA();
    await toB;

    expect(store.getState()).toMatchObject({ status: 'connected', channelId: 'c' });
    expect(fetchToken.mock.calls.map(([, channelId]) => channelId)).toEqual(['a', 'c']);
    // Only A (closed) and C: B never opened a room that nobody controls.
    expect(rooms).toHaveLength(2);
    expect(rooms[1]?.disconnect).not.toHaveBeenCalled();
  });

  it('ends the call when the session ends, and keeps it through a token refresh', async () => {
    const { store, rooms } = setup();
    const session = createStore<{ accessToken: string | undefined }>(() => ({
      accessToken: 'token-1',
    }));
    const stop = endCallOnSessionLoss(store, session);
    await store.getState().join('acme', 'c1');

    session.setState({ accessToken: 'token-2' });
    expect(store.getState().status).toBe('connected');

    session.setState({ accessToken: undefined });
    await vi.waitFor(() => {
      expect(store.getState().status).toBe('idle');
    });
    expect(rooms[0]?.disconnect).toHaveBeenCalledWith(true);
    stop();
  });
});

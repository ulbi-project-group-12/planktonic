import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type Room, RoomEvent, Track } from 'livekit-client';
import { describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand';
import { renderWithIntl } from '@/shared/lib/testing';
import type { VoiceRoomActions, VoiceRoomState } from '../model/voice-room-store';
import { ScreenShareStage } from './screen-share-stage';

type Listener = () => void;

/** A remote screen track: `attach` and `detach` are spied, the element is the stage's own. */
function screenTrack() {
  return { kind: Track.Kind.Video, attach: vi.fn(), detach: vi.fn() };
}
type FakeTrack = ReturnType<typeof screenTrack>;

class FakeParticipant {
  identity: string;
  name: string;
  screen: FakeTrack | null = null;
  screenMuted = false;

  constructor(identity: string, name: string) {
    this.identity = identity;
    this.name = name;
  }

  getTrackPublication(source: Track.Source) {
    if (source !== Track.Source.ScreenShare || !this.screen) return undefined;
    return { isSubscribed: true, isMuted: this.screenMuted, track: this.screen };
  }
}

/** The part of a LiveKit `Room` the stage reads, moved by the test. */
class FakeRoom {
  private listeners = new Map<string, Set<Listener>>();
  remoteParticipants = new Map<string, FakeParticipant>();

  on(event: string, listener: Listener) {
    const set = this.listeners.get(event) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(event, set);
    return this;
  }

  off(event: string, listener: Listener) {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  emit(event: string) {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }

  count() {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  share(identity: string, name: string) {
    const participant =
      this.remoteParticipants.get(identity) ?? new FakeParticipant(identity, name);
    this.remoteParticipants.set(identity, participant);
    participant.screen = screenTrack();
    this.emit(RoomEvent.TrackSubscribed);
    return participant.screen;
  }

  mute(identity: string, muted: boolean) {
    const participant = this.remoteParticipants.get(identity);
    if (participant) participant.screenMuted = muted;
    this.emit(muted ? RoomEvent.TrackMuted : RoomEvent.TrackUnmuted);
  }

  stop(identity: string) {
    const participant = this.remoteParticipants.get(identity);
    if (participant) participant.screen = null;
    this.emit(RoomEvent.TrackUnpublished);
  }
}

function setup(state: Partial<VoiceRoomState> = {}) {
  const room = new FakeRoom();
  const actions: VoiceRoomActions = {
    join: vi.fn(async () => {}),
    leave: vi.fn(async () => {}),
    toggleMic: vi.fn(async () => {}),
    retryMic: vi.fn(async () => {}),
    startAudio: vi.fn(async () => {}),
    toggleScreenShare: vi.fn(async () => {}),
    clearError: vi.fn(),
  };
  const store = createStore<VoiceRoomState & VoiceRoomActions>()(() => ({
    status: 'connected',
    workspaceSlug: 'acme',
    channelId: 'c1',
    micEnabled: true,
    audioBlocked: false,
    error: null,
    errorChannelId: null,
    screenSharing: false,
    screenPending: false,
    room: room as unknown as Room,
    ...state,
    ...actions,
  }));
  return { room, store };
}

describe('ScreenShareStage (UL-446)', () => {
  it('renders nothing while nobody shares', () => {
    const { store } = setup();
    renderWithIntl(<ScreenShareStage channelId="c1" store={store} />);

    expect(screen.queryByRole('region', { name: 'Screen sharing' })).toBeNull();
  });

  it("shows a participant's share and removes it when the share ends", () => {
    const { room, store } = setup();
    renderWithIntl(<ScreenShareStage channelId="c1" store={store} />);

    let track: FakeTrack | undefined;
    act(() => {
      track = room.share('u-grace', 'Grace Hopper');
    });
    const video = screen.getByLabelText('Grace Hopper’s screen');
    expect(video.tagName).toBe('VIDEO');
    expect(track?.attach).toHaveBeenCalledWith(video);

    act(() => {
      room.stop('u-grace');
    });
    expect(screen.queryByRole('region', { name: 'Screen sharing' })).toBeNull();
    expect(track?.detach).toHaveBeenCalledWith(video);
  });

  it('shows the newest share and switches to another on click', async () => {
    const { room, store } = setup();
    renderWithIntl(<ScreenShareStage channelId="c1" store={store} />);

    act(() => {
      room.share('u-grace', 'Grace Hopper');
    });
    act(() => {
      room.share('u-alan', 'Alan Turing');
    });
    expect(screen.getByLabelText('Alan Turing’s screen')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show Alan Turing' })).toHaveAttribute(
      'aria-current',
      'true',
    );

    await userEvent.click(screen.getByRole('button', { name: 'Show Grace Hopper' }));
    expect(screen.getByLabelText('Grace Hopper’s screen')).toBeInTheDocument();

    // The picked share ends: back to the one left.
    act(() => {
      room.stop('u-grace');
    });
    expect(screen.getByLabelText('Alan Turing’s screen')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Show / })).toBeNull();
  });

  it('tells the sharer they are presenting', () => {
    const { store } = setup({ screenSharing: true });
    renderWithIntl(<ScreenShareStage channelId="c1" store={store} />);

    expect(screen.getByText('You are sharing your screen')).toBeInTheDocument();
  });

  it('hides a paused share instead of freezing on its last frame', () => {
    const { room, store } = setup();
    renderWithIntl(<ScreenShareStage channelId="c1" store={store} />);
    act(() => {
      room.share('u-grace', 'Grace Hopper');
    });

    act(() => {
      room.mute('u-grace', true);
    });
    expect(screen.queryByRole('region', { name: 'Screen sharing' })).toBeNull();

    act(() => {
      room.mute('u-grace', false);
    });
    expect(screen.getByLabelText('Grace Hopper’s screen')).toBeInTheDocument();
  });

  it('shows nothing for a call in another channel', () => {
    const { room, store } = setup();
    renderWithIntl(<ScreenShareStage channelId="c2" store={store} />);

    act(() => {
      room.share('u-grace', 'Grace Hopper');
    });
    expect(screen.queryByRole('region', { name: 'Screen sharing' })).toBeNull();
  });

  it('stops listening to the room when the call ends or the stage unmounts', () => {
    const { room, store } = setup();
    const { unmount } = renderWithIntl(<ScreenShareStage channelId="c1" store={store} />);
    expect(room.count()).toBeGreaterThan(0);

    act(() => {
      store.setState({ status: 'idle', channelId: null, room: null });
    });
    expect(room.count()).toBe(0);

    act(() => {
      store.setState({ status: 'connected', channelId: 'c1', room: room as unknown as Room });
    });
    expect(room.count()).toBeGreaterThan(0);
    unmount();
    expect(room.count()).toBe(0);
  });
});

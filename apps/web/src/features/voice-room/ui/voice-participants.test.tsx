import { act, screen, within } from '@testing-library/react';
import { ParticipantEvent, type Room, RoomEvent } from 'livekit-client';
import { describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand';
import { renderWithIntl } from '@/shared/lib/testing';
import type { VoiceRoomActions, VoiceRoomState } from '../model/voice-room-store';
import { VoiceParticipants } from './voice-participants';

type Listener = () => void;

/** A tiny event emitter with the `on`/`off` shape of LiveKit's rooms and participants. */
class Emitter {
  private listeners = new Map<string, Set<Listener>>();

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

  count(event: string) {
    return this.listeners.get(event)?.size ?? 0;
  }
}

class FakeParticipant extends Emitter {
  isSpeaking = false;
  identity: string;
  name: string;
  isMicrophoneEnabled: boolean;

  constructor(identity: string, name: string, isMicrophoneEnabled = true) {
    super();
    this.identity = identity;
    this.name = name;
    this.isMicrophoneEnabled = isMicrophoneEnabled;
  }

  speak(speaking: boolean) {
    this.isSpeaking = speaking;
    this.emit(ParticipantEvent.IsSpeakingChanged);
  }
}

class FakeRoom extends Emitter {
  localParticipant = new FakeParticipant('u-me', 'Ada Lovelace');
  remoteParticipants = new Map<string, FakeParticipant>();

  add(participant: FakeParticipant) {
    this.remoteParticipants.set(participant.identity, participant);
    this.emit(RoomEvent.ParticipantConnected);
  }

  remove(identity: string) {
    this.remoteParticipants.delete(identity);
    this.emit(RoomEvent.ParticipantDisconnected);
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

const list = () => screen.getByRole('list');
const row = (name: RegExp) => within(list()).getByText(name).closest('li')!;

describe('VoiceParticipants', () => {
  it('lists the local participant first, then the others by name, and follows joins and leaves', () => {
    const { room, store } = setup();
    room.remoteParticipants.set('u-2', new FakeParticipant('u-2', 'Grace Hopper'));
    renderWithIntl(<VoiceParticipants channelId="c1" store={store} />);

    expect(screen.getByText('2 people in the room')).toBeInTheDocument();
    const names = () =>
      within(list())
        .getAllByRole('listitem')
        .map((item) => item.dataset.identity);
    expect(names()).toEqual(['u-me', 'u-2']);
    expect(within(list()).getByText('Ada Lovelace (you)')).toBeInTheDocument();

    act(() => {
      room.add(new FakeParticipant('u-3', 'Barbara Liskov'));
    });
    expect(names()).toEqual(['u-me', 'u-3', 'u-2']);

    act(() => {
      room.remove('u-2');
    });
    expect(names()).toEqual(['u-me', 'u-3']);
    expect(screen.getByText('2 people in the room')).toBeInTheDocument();
  });

  it('marks a muted microphone and clears the mark on unmute', () => {
    const { room, store } = setup();
    const grace = new FakeParticipant('u-2', 'Grace Hopper', false);
    room.remoteParticipants.set('u-2', grace);
    renderWithIntl(<VoiceParticipants channelId="c1" store={store} />);

    expect(within(row(/Grace Hopper/)).getByRole('img', { name: 'Microphone off' })).toBeVisible();

    act(() => {
      grace.isMicrophoneEnabled = true;
      room.emit(RoomEvent.TrackUnmuted);
    });
    expect(within(row(/Grace Hopper/)).queryByRole('img', { name: 'Microphone off' })).toBeNull();
  });

  it('follows the local mute, the local mic being published and a rename', () => {
    const { room, store } = setup();
    room.localParticipant.isMicrophoneEnabled = false;
    const grace = new FakeParticipant('u-2', 'Grace Hopper');
    room.remoteParticipants.set('u-2', grace);
    renderWithIntl(<VoiceParticipants channelId="c1" store={store} />);
    const muted = () => within(row(/Ada Lovelace/)).queryByRole('img', { name: 'Microphone off' });
    expect(muted()).toBeVisible();

    act(() => {
      room.localParticipant.isMicrophoneEnabled = true;
      room.emit(RoomEvent.LocalTrackPublished);
    });
    expect(muted()).toBeNull();

    act(() => {
      room.localParticipant.isMicrophoneEnabled = false;
      room.emit(RoomEvent.TrackMuted);
    });
    expect(muted()).toBeVisible();

    act(() => {
      grace.name = 'Rear Admiral Hopper';
      room.emit(RoomEvent.ParticipantNameChanged);
    });
    expect(within(list()).getByText('Rear Admiral Hopper')).toHaveAttribute(
      'title',
      'Rear Admiral Hopper',
    );
  });

  it('rings the speaker while they speak and stops when they go quiet', () => {
    const { room, store } = setup();
    const grace = new FakeParticipant('u-2', 'Grace Hopper');
    room.remoteParticipants.set('u-2', grace);
    renderWithIntl(<VoiceParticipants channelId="c1" store={store} />);

    expect(row(/Grace Hopper/)).not.toHaveAttribute('data-speaking');

    act(() => {
      grace.speak(true);
    });
    expect(row(/Grace Hopper/)).toHaveAttribute('data-speaking', 'true');
    expect(row(/Ada Lovelace/)).not.toHaveAttribute('data-speaking');

    act(() => {
      grace.speak(false);
    });
    expect(row(/Grace Hopper/)).not.toHaveAttribute('data-speaking');
  });

  it('shows nothing when the call is in another channel or there is none', () => {
    const { store } = setup({ channelId: 'c2' });
    const { container } = renderWithIntl(<VoiceParticipants channelId="c1" store={store} />);

    expect(container).toBeEmptyDOMElement();
  });

  it('unsubscribes from the room and the participants when the call ends', () => {
    const { room, store } = setup();
    renderWithIntl(<VoiceParticipants channelId="c1" store={store} />);
    expect(room.count(RoomEvent.ParticipantConnected)).toBe(1);
    expect(room.localParticipant.count(ParticipantEvent.IsSpeakingChanged)).toBe(1);

    act(() => {
      store.setState({ status: 'idle', channelId: null, room: null });
    });

    expect(room.count(RoomEvent.ParticipantConnected)).toBe(0);
    expect(room.localParticipant.count(ParticipantEvent.IsSpeakingChanged)).toBe(0);
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('counts people in Russian', () => {
    const { room, store } = setup();
    for (const id of ['u-2', 'u-3', 'u-4', 'u-5']) {
      room.remoteParticipants.set(id, new FakeParticipant(id, `Участник ${id}`));
    }
    renderWithIntl(<VoiceParticipants channelId="c1" store={store} />, { locale: 'ru' });

    expect(screen.getByText('5 участников в комнате')).toBeInTheDocument();
  });
});

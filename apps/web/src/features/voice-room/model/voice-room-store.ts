import { ConnectionState, type RemoteTrack, Room, RoomEvent, Track } from 'livekit-client';
import { createStore, type StoreApi } from 'zustand';
import { hasApiStatus, voiceCreateToken } from '@/shared/api';

/**
 * The tab's voice call (UL-443, STACK §3.3): client state, not server data, so it lives in a
 * Zustand store and not in TanStack Query. One call per tab. The store sits at module level,
 * above every page, so the LiveKit `Room` survives re-renders and navigation: moving to another
 * channel keeps the call, and the controls on that channel's page offer to leave it or to switch.
 *
 * | Status         | Meaning                                                            |
 * |----------------|--------------------------------------------------------------------|
 * | `idle`         | no call; `error` may tell why the last one ended or failed          |
 * | `connecting`   | asking the api for a token, then connecting to LiveKit              |
 * | `connected`    | in the room: remote audio plays, the microphone follows `micEnabled` |
 * | `reconnecting` | LiveKit lost the connection and is getting it back on its own        |
 */
export type VoiceStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting';

/**
 * Why a call did not start or ended without the user's Leave.
 * - `noAccess`: the api refused the token (403 archived channel, 404 no access).
 * - `notConfigured`: the api answers 503, voice rooms are not set up on this server.
 * - `tokenFailed`: any other failure of the token request.
 * - `connectFailed`: the token came, LiveKit did not accept the connection.
 * - `micUnavailable`: in the room, but the microphone was refused or is missing; the user still
 *   hears the others.
 * - `dropped`: the server or the network ended the call.
 */
export type VoiceError =
  'noAccess' | 'notConfigured' | 'tokenFailed' | 'connectFailed' | 'micUnavailable' | 'dropped';

export interface VoiceRoomState {
  status: VoiceStatus;
  /** Workspace and channel of the call; null when idle. */
  workspaceSlug: string | null;
  channelId: string | null;
  /** Whether our microphone track is live (unmuted). */
  micEnabled: boolean;
  /** The browser blocked audio playback (autoplay policy); `startAudio` from a click fixes it. */
  audioBlocked: boolean;
  error: VoiceError | null;
}

export interface VoiceRoomActions {
  /** Joins the channel's room, leaving a call in another channel first. */
  join: (workspaceSlug: string, channelId: string) => Promise<void>;
  /** Ends the call and stops the microphone track, so the browser's indicator goes off. */
  leave: () => Promise<void>;
  /** Mutes or unmutes the published microphone track: the others see "muted", not "gone". */
  toggleMic: () => Promise<void>;
  /** Resumes audio playback the browser blocked. Call it from a click handler only. */
  startAudio: () => Promise<void>;
  clearError: () => void;
}

export type VoiceRoomStore = StoreApi<VoiceRoomState & VoiceRoomActions>;

export interface VoiceRoomDeps {
  createRoom: () => Room;
  fetchToken: (workspaceSlug: string, channelId: string) => Promise<{ url: string; token: string }>;
  /** Where remote audio elements are mounted; they are hidden and only play sound. */
  audioContainer: () => HTMLElement;
}

const idleState: VoiceRoomState = {
  status: 'idle',
  workspaceSlug: null,
  channelId: null,
  micEnabled: false,
  audioBlocked: false,
  error: null,
};

function tokenError(error: unknown): VoiceError {
  if (hasApiStatus(error, 503)) return 'notConfigured';
  if (hasApiStatus(error, 403) || hasApiStatus(error, 404)) return 'noAccess';
  return 'tokenFailed';
}

export function createVoiceRoomStore(deps: VoiceRoomDeps): VoiceRoomStore {
  let room: Room | null = null;
  // Bumped by every join and leave: a join that finishes after a newer join or a leave started
  // drops its own room instead of overwriting the state.
  let generation = 0;
  const audioElements = new Set<HTMLMediaElement>();

  function removeAudio() {
    for (const element of audioElements) element.remove();
    audioElements.clear();
  }

  function wire(target: Room, own: number) {
    const current = () => own === generation && room === target;
    target
      .on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
        if (!current() || track.kind !== Track.Kind.Audio) return;
        const element = track.attach();
        element.hidden = true;
        audioElements.add(element);
        deps.audioContainer().append(element);
      })
      .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
        for (const element of track.detach()) {
          audioElements.delete(element);
          element.remove();
        }
      })
      .on(RoomEvent.AudioPlaybackStatusChanged, () => {
        if (current()) store.setState({ audioBlocked: !target.canPlaybackAudio });
      })
      .on(RoomEvent.ConnectionStateChanged, (state: ConnectionState) => {
        if (!current()) return;
        if (
          state === ConnectionState.Reconnecting ||
          state === ConnectionState.SignalReconnecting
        ) {
          store.setState({ status: 'reconnecting' });
        } else if (
          state === ConnectionState.Connected &&
          store.getState().status === 'reconnecting'
        ) {
          store.setState({ status: 'connected' });
        }
      })
      .on(RoomEvent.Disconnected, () => {
        // Our own leave() bumps the generation first, so only a drop gets here as current.
        if (!current()) return;
        room = null;
        removeAudio();
        store.setState({ ...idleState, error: 'dropped' });
      });
  }

  async function leave() {
    generation += 1;
    const leaving = room;
    room = null;
    removeAudio();
    store.setState({ ...idleState });
    // `true` stops the local tracks too: the microphone is released, not only unpublished.
    if (leaving) await leaving.disconnect(true);
  }

  async function join(workspaceSlug: string, channelId: string) {
    const state = store.getState();
    if (state.status !== 'idle' && state.channelId === channelId) return;
    if (state.status !== 'idle') await leave();

    generation += 1;
    const own = generation;
    store.setState({ ...idleState, status: 'connecting', workspaceSlug, channelId });

    let credentials: { url: string; token: string };
    try {
      credentials = await deps.fetchToken(workspaceSlug, channelId);
    } catch (error) {
      if (own === generation) store.setState({ ...idleState, error: tokenError(error) });
      return;
    }
    if (own !== generation) return;

    const next = deps.createRoom();
    room = next;
    wire(next, own);
    try {
      await next.connect(credentials.url, credentials.token);
    } catch {
      if (room === next) room = null;
      await next.disconnect(true);
      if (own === generation) store.setState({ ...idleState, error: 'connectFailed' });
      return;
    }
    if (own !== generation) {
      await next.disconnect(true);
      return;
    }
    store.setState({ status: 'connected', audioBlocked: !next.canPlaybackAudio });

    try {
      await next.localParticipant.setMicrophoneEnabled(true);
      if (own === generation) store.setState({ micEnabled: true });
    } catch {
      if (own === generation) store.setState({ micEnabled: false, error: 'micUnavailable' });
    }
  }

  async function toggleMic() {
    const target = room;
    const { status, micEnabled } = store.getState();
    if (!target || status === 'idle' || status === 'connecting') return;
    const next = !micEnabled;
    try {
      await target.localParticipant.setMicrophoneEnabled(next);
      if (room === target) store.setState({ micEnabled: next, error: null });
    } catch {
      if (room === target) store.setState({ micEnabled: false, error: 'micUnavailable' });
    }
  }

  async function startAudio() {
    const target = room;
    if (!target) return;
    await target.startAudio();
    if (room === target) store.setState({ audioBlocked: !target.canPlaybackAudio });
  }

  const store = createStore<VoiceRoomState & VoiceRoomActions>()(() => ({
    ...idleState,
    join,
    leave,
    toggleMic,
    startAudio,
    clearError: () => {
      store.setState({ error: null });
    },
  }));
  return store;
}

let browserStore: VoiceRoomStore | null = null;

/**
 * The tab's store, created on first use in the browser. It also ends the call on `pagehide`
 * (tab closed, reload, navigation away from the app), so the room does not keep a ghost
 * participant until LiveKit times it out.
 */
export function getVoiceRoomStore(): VoiceRoomStore {
  if (browserStore) return browserStore;
  const store = createVoiceRoomStore({
    createRoom: () => new Room({ adaptiveStream: true, dynacast: true }),
    fetchToken: (workspaceSlug, channelId) => voiceCreateToken(workspaceSlug, channelId),
    audioContainer: () => document.body,
  });
  // The server render of a client component gets a throwaway idle store: nothing joins there,
  // and a module-level store would be shared between requests.
  if (typeof window === 'undefined') return store;
  window.addEventListener('pagehide', () => {
    void store.getState().leave();
  });
  browserStore = store;
  return store;
}

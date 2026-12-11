import {
  ConnectionState,
  createLocalAudioTrack,
  DisconnectReason,
  MediaDeviceFailure,
  type LocalAudioTrack,
  type LocalTrack,
  type RemoteTrack,
  type ScreenShareCaptureOptions,
  Room,
  RoomEvent,
  Track,
} from 'livekit-client';
import { createStore, type StoreApi } from 'zustand';
import { hasApiStatus, sessionStore, voiceCreateToken } from '@/shared/api';

/**
 * The tab's voice call (UL-443, STACK §3.3): client state, not server data, so it lives in a
 * Zustand store and not in TanStack Query. One call per tab. The store sits at module level,
 * above every page, so the LiveKit `Room` survives re-renders and navigation: moving to another
 * channel keeps the call, and the controls on that channel's page offer to leave it or to switch.
 *
 * | Status         | Meaning                                                            |
 * |----------------|--------------------------------------------------------------------|
 * | `idle`         | no call; `error` may tell why the last attempt failed or ended      |
 * | `connecting`   | asking the api for a token, then connecting to LiveKit              |
 * | `connected`    | in the room: remote audio plays, the microphone follows `micEnabled` |
 * | `reconnecting` | LiveKit lost the connection and is getting it back on its own        |
 */
export type VoiceStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting';

/**
 * Why a call did not start, ended without the user's Leave, or runs without a microphone. Each
 * one has its own text and action in the controls (UL-445).
 * - `noAccess`: the api refused the token (403 archived channel, 404 no access).
 * - `notConfigured`: the api answers 503, voice rooms are not set up on this server.
 * - `tokenFailed`: any other failure of the token request.
 * - `connectFailed`: the token came, LiveKit did not accept the connection.
 * - Microphone, the user stays in the room and hears the others (decision: a listener without a
 *   microphone is allowed): `micDenied` (the browser or the site settings refused it),
 *   `micNotFound` (no input device), `micInUse` (another app holds it), `micUnavailable` (any
 *   other failure).
 * - The call ended: `removed` (taken out of the room, e.g. removed from the channel, UL-442),
 *   `roomClosed` (the room was deleted), `duplicate` (the same account joined from another tab
 *   or device), `dropped` (the connection was lost and LiveKit could not get it back).
 * - `screenFailed`: screen sharing could not start for a reason other than the user cancelling
 *   the picker (UL-446); the call goes on.
 */
export type VoiceError =
  | 'noAccess'
  | 'notConfigured'
  | 'tokenFailed'
  | 'connectFailed'
  | 'micDenied'
  | 'micNotFound'
  | 'micInUse'
  | 'micUnavailable'
  | 'removed'
  | 'roomClosed'
  | 'duplicate'
  | 'dropped'
  | 'screenFailed';

/** Errors that leave the user in the room without a microphone. */
export const MIC_ERRORS: readonly VoiceError[] = [
  'micDenied',
  'micNotFound',
  'micInUse',
  'micUnavailable',
];

export interface VoiceRoomState {
  status: VoiceStatus;
  /** Workspace and channel of the call; null when idle. */
  workspaceSlug: string | null;
  channelId: string | null;
  /** Whether our microphone track is live (published and unmuted). */
  micEnabled: boolean;
  /** The browser blocked audio playback (autoplay policy); `startAudio` from a click fixes it. */
  audioBlocked: boolean;
  error: VoiceError | null;
  /** The channel the error belongs to, so another channel's page does not show it. */
  errorChannelId: string | null;
  /**
   * The connected LiveKit room, for hooks that read participants and speakers straight from it
   * (UL-444): the store keeps only what the room does not know. Null unless connected.
   */
  room: Room | null;
  /**
   * Whether we share our screen (UL-446). Read from the room's local participant on every
   * publish and unpublish, so the browser's own "Stop sharing" resets it like our button does.
   */
  screenSharing: boolean;
  /** A share is starting or stopping (the picker is open): the button waits. */
  screenPending: boolean;
}

export interface VoiceRoomActions {
  /** Joins the channel's room, leaving a call in another channel first. */
  join: (workspaceSlug: string, channelId: string) => Promise<void>;
  /** Ends the call and stops the microphone track, so the browser's indicator goes off. */
  leave: () => Promise<void>;
  /** Mutes or unmutes the published microphone track: the others see "muted", not "gone". */
  toggleMic: () => Promise<void>;
  /** Asks for the microphone again after a failure. Call it from a click handler. */
  retryMic: () => Promise<void>;
  /** Starts or stops sharing the screen. Start it from a click handler (the browser asks). */
  toggleScreenShare: () => Promise<void>;
  /** Resumes audio playback the browser blocked. Call it from a click handler only. */
  startAudio: () => Promise<void>;
  clearError: () => void;
}

export type VoiceRoomStore = StoreApi<VoiceRoomState & VoiceRoomActions>;

export interface VoiceRoomDeps {
  createRoom: () => Room;
  fetchToken: (workspaceSlug: string, channelId: string) => Promise<{ url: string; token: string }>;
  /** Opens the microphone (the browser's permission prompt happens here). */
  createMicTrack: () => Promise<LocalAudioTrack>;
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
  errorChannelId: null,
  room: null,
  screenSharing: false,
  screenPending: false,
};

/**
 * The user closed the screen picker without choosing: not an error. Browsers reject a cancel and
 * an OS-level denial (macOS Screen Recording off: "Permission denied by system") with the same
 * `NotAllowedError`; only the message tells them apart, and the denial must reach the user.
 */
function isPickerCancel(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    error.name === 'NotAllowedError' &&
    !/system/i.test(error.message)
  );
}

/**
 * Screen capture (UL-446): the screen's sound too where the browser offers it (a tab's sound in
 * Chromium), but never this tab or the system sound, which carry the call itself and would send
 * everyone's voices back as echo.
 */
const SCREEN_CAPTURE: ScreenShareCaptureOptions = {
  audio: true,
  selfBrowserSurface: 'exclude',
  systemAudio: 'exclude',
};

/** Clears the shown error only if it is a microphone one: a screen error has its own life. */
function clearedMicError(state: VoiceRoomState): Partial<VoiceRoomState> {
  return state.error && MIC_ERRORS.includes(state.error)
    ? { error: null, errorChannelId: null }
    : {};
}

function micError(error: unknown): VoiceError {
  // getFailure reads `error.name` and throws on a primitive: hand it objects only.
  const failure =
    typeof error === 'object' && error !== null ? MediaDeviceFailure.getFailure(error) : undefined;
  switch (failure) {
    case MediaDeviceFailure.PermissionDenied:
      return 'micDenied';
    case MediaDeviceFailure.NotFound:
      return 'micNotFound';
    case MediaDeviceFailure.DeviceInUse:
      return 'micInUse';
    default:
      return 'micUnavailable';
  }
}

function disconnectError(reason: DisconnectReason | undefined): VoiceError {
  switch (reason) {
    case DisconnectReason.PARTICIPANT_REMOVED:
      return 'removed';
    case DisconnectReason.ROOM_DELETED:
      return 'roomClosed';
    case DisconnectReason.DUPLICATE_IDENTITY:
      return 'duplicate';
    default:
      return 'dropped';
  }
}

function tokenError(error: unknown): VoiceError {
  if (hasApiStatus(error, 503)) return 'notConfigured';
  if (hasApiStatus(error, 403) || hasApiStatus(error, 404)) return 'noAccess';
  return 'tokenFailed';
}

export function createVoiceRoomStore(deps: VoiceRoomDeps): VoiceRoomStore {
  let room: Room | null = null;
  // Our microphone. The store opens it itself (not `setMicrophoneEnabled`), so a call that ends
  // while the permission prompt is open can stop the track the moment it arrives.
  let micTrack: LocalAudioTrack | null = null;
  // Bumped by every join, leave and drop: work that finishes after a newer one started drops its
  // own result instead of overwriting the state.
  let generation = 0;
  // The microphone request in flight (permission prompt, publish), if any.
  let micRequest: Promise<void> | null = null;
  // Bumped by every join call: a switch that waited for the previous call to close gives up when
  // another join started meanwhile (leave() bumps `generation`, so that cannot tell).
  let joinSeq = 0;
  const audioElements = new Set<HTMLMediaElement>();

  function teardown() {
    generation += 1;
    room = null;
    micTrack?.stop();
    micTrack = null;
    // A request still waiting on the prompt finds the generation changed and stops its track.
    micRequest = null;
    for (const element of audioElements) element.remove();
    audioElements.clear();
  }

  function fail(error: VoiceError, channelId: string | null) {
    store.setState({ ...idleState, error, errorChannelId: channelId });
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
        // Video (a screen share) belongs to the stage's own <video>: never remove it here.
        if (track.kind !== Track.Kind.Audio) return;
        for (const element of track.detach()) {
          audioElements.delete(element);
          element.remove();
        }
      })
      .on(RoomEvent.LocalTrackPublished, () => {
        if (current())
          store.setState({ screenSharing: target.localParticipant.isScreenShareEnabled });
      })
      .on(RoomEvent.LocalTrackUnpublished, () => {
        // Also the browser's "Stop sharing": the SDK unpublishes an ended screen track itself.
        if (current())
          store.setState({ screenSharing: target.localParticipant.isScreenShareEnabled });
      })
      .on(RoomEvent.AudioPlaybackStatusChanged, () => {
        if (current()) store.setState({ audioBlocked: !target.canPlaybackAudio });
      })
      .on(RoomEvent.ConnectionStateChanged, (state: ConnectionState) => {
        if (!current()) return;
        // A short signal-only reconnect (SignalReconnecting) keeps media flowing: not shown.
        if (state === ConnectionState.Reconnecting) {
          store.setState({ status: 'reconnecting' });
        } else if (
          state === ConnectionState.Connected &&
          store.getState().status === 'reconnecting'
        ) {
          store.setState({ status: 'connected' });
        }
      })
      .on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
        // Our own leave() tears down first, so only a drop gets here as current.
        if (!current()) return;
        const { channelId, status } = store.getState();
        teardown();
        // The SDK also reports a refused connect as a disconnect, before connect() rejects: a call
        // that never started did not drop. A forced reason (removed, duplicate) is kept as is.
        const error = disconnectError(reason);
        fail(status === 'connecting' && error === 'dropped' ? 'connectFailed' : error, channelId);
      });
  }

  /**
   * Opens and publishes the microphone, one request at a time: a second Try again or Unmute
   * while the permission prompt is open waits for the first instead of publishing a second
   * track that Mute would not reach.
   */
  function publishMic(target: Room, own: number, channelId: string): Promise<void> {
    if (micRequest) return micRequest;
    const request = openAndPublishMic(target, own, channelId).finally(() => {
      if (micRequest === request) micRequest = null;
    });
    micRequest = request;
    return request;
  }

  /** Opens and publishes the microphone; a stale result is stopped at once. */
  async function openAndPublishMic(target: Room, own: number, channelId: string) {
    const isCurrent = () => own === generation && room === target;
    let track: LocalAudioTrack;
    try {
      track = await deps.createMicTrack();
    } catch (error) {
      if (isCurrent()) {
        store.setState({ micEnabled: false, error: micError(error), errorChannelId: channelId });
      }
      return;
    }
    if (!isCurrent()) {
      track.stop();
      return;
    }
    micTrack = track;
    try {
      await target.localParticipant.publishTrack(track);
    } catch {
      if (micTrack === track) {
        track.stop();
        micTrack = null;
      }
      if (isCurrent()) {
        store.setState({ micEnabled: false, error: 'micUnavailable', errorChannelId: channelId });
      }
      return;
    }
    // Mute may have been pressed while the track was being published: show what the track does.
    if (isCurrent()) {
      store.setState({ micEnabled: !track.isMuted, ...clearedMicError(store.getState()) });
    }
  }

  async function leave() {
    const leaving = room;
    teardown();
    store.setState({ ...idleState });
    // `true` stops the published local tracks too: the microphone is released, not only
    // unpublished.
    if (leaving) await leaving.disconnect(true);
  }

  async function join(workspaceSlug: string, channelId: string) {
    const state = store.getState();
    if (state.status !== 'idle' && state.channelId === channelId) return;
    joinSeq += 1;
    const ticket = joinSeq;
    if (state.status !== 'idle') {
      await leave();
      if (ticket !== joinSeq) return;
    }

    generation += 1;
    const own = generation;
    store.setState({ ...idleState, status: 'connecting', workspaceSlug, channelId });

    let credentials: { url: string; token: string };
    try {
      credentials = await deps.fetchToken(workspaceSlug, channelId);
    } catch (error) {
      if (own === generation) fail(tokenError(error), channelId);
      return;
    }
    if (own !== generation) return;

    const next = deps.createRoom();
    room = next;
    wire(next, own);
    const isCurrent = () => own === generation && room === next;
    try {
      await next.connect(credentials.url, credentials.token);
    } catch {
      const stillOurs = isCurrent();
      if (room === next) room = null;
      await next.disconnect(true);
      if (stillOurs) fail('connectFailed', channelId);
      return;
    }
    if (!isCurrent()) {
      await next.disconnect(true);
      return;
    }
    store.setState({ status: 'connected', audioBlocked: !next.canPlaybackAudio, room: next });
    await publishMic(next, own, channelId);
  }

  async function retryMic() {
    const target = room;
    const { status, channelId } = store.getState();
    if (
      !target ||
      micTrack ||
      !channelId ||
      (status !== 'connected' && status !== 'reconnecting')
    ) {
      return;
    }
    // The error stays until the attempt settles: success clears it, failure replaces it, and the
    // notice with the focused Try again button stays mounted meanwhile.
    await publishMic(target, generation, channelId);
  }

  async function toggleMic() {
    const target = room;
    const { status, micEnabled, channelId } = store.getState();
    if (!target || !channelId || (status !== 'connected' && status !== 'reconnecting')) return;
    if (!micTrack) {
      // Refused or missing before: ask again (the user may have allowed it meanwhile).
      await retryMic();
      return;
    }
    const track = micTrack;
    try {
      if (micEnabled) await track.mute();
      else await track.unmute();
      if (micTrack === track) {
        store.setState({ micEnabled: !micEnabled, ...clearedMicError(store.getState()) });
      }
    } catch (error) {
      if (micTrack === track) {
        store.setState({ micEnabled: false, error: micError(error), errorChannelId: channelId });
      }
    }
  }

  async function toggleScreenShare() {
    const target = room;
    const { status, screenSharing, screenPending } = store.getState();
    if (!target || screenPending || (status !== 'connected' && status !== 'reconnecting')) return;
    store.setState({ screenPending: true });
    try {
      if (screenSharing) await target.localParticipant.setScreenShareEnabled(false);
      else await startScreenShare(target);
    } finally {
      if (room === target) {
        store.setState({
          screenPending: false,
          screenSharing: target.localParticipant.isScreenShareEnabled,
        });
      }
    }
  }

  /**
   * Opens the picker, then publishes what the user chose. The two steps are apart (like the
   * microphone) so a capture granted after Leave, a switch or a drop is stopped at once instead
   * of lingering in a room that is gone.
   */
  async function startScreenShare(target: Room) {
    const fail = (error: unknown) => {
      if (room !== target || isPickerCancel(error)) return;
      // A microphone error keeps its notice and Try again: it matters more than this one.
      const { error: shown, channelId } = store.getState();
      if (shown && MIC_ERRORS.includes(shown)) return;
      store.setState({ error: 'screenFailed', errorChannelId: channelId });
    };
    let tracks: LocalTrack[];
    try {
      tracks = await target.localParticipant.createScreenTracks(SCREEN_CAPTURE);
    } catch (error) {
      fail(error);
      return;
    }
    const stopAll = () => {
      for (const track of tracks) track.stop();
    };
    // Gone meanwhile, or already stopped with the browser's own button before publishing.
    if (room !== target || tracks.some((t) => t.mediaStreamTrack.readyState === 'ended')) {
      stopAll();
      return;
    }
    try {
      for (const track of tracks) await target.localParticipant.publishTrack(track);
    } catch (error) {
      for (const track of tracks) {
        await target.localParticipant.unpublishTrack(track).catch(() => undefined);
      }
      stopAll();
      fail(error);
      return;
    }
    if (room === target && store.getState().error === 'screenFailed') {
      store.setState({ error: null, errorChannelId: null });
    }
  }

  async function startAudio() {
    const target = room;
    if (!target) return;
    try {
      await target.startAudio();
    } catch {
      // Still blocked: the button stays for another click.
    }
    if (room === target) store.setState({ audioBlocked: !target.canPlaybackAudio });
  }

  const store = createStore<VoiceRoomState & VoiceRoomActions>()(() => ({
    ...idleState,
    join,
    leave,
    toggleMic,
    retryMic,
    toggleScreenShare,
    startAudio,
    clearError: () => {
      store.setState({ error: null, errorChannelId: null });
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
    createMicTrack: () => createLocalAudioTrack({ echoCancellation: true, noiseSuppression: true }),
    audioContainer: () => document.body,
  });
  // The server render of a client component gets a throwaway idle store: nothing joins there,
  // and a module-level store would be shared between requests.
  if (typeof window === 'undefined') return store;
  window.addEventListener('pagehide', () => {
    void store.getState().leave();
  });
  endCallOnSessionLoss(store, sessionStore);
  browserStore = store;
  return store;
}

/**
 * Ends the call when the session ends (sign-out, or a session the server no longer refreshes): the
 * login screen comes by client navigation, which fires no `pagehide`, and has no call controls.
 * A refreshed access token replaces the old one directly, so a refresh keeps the call.
 */
export function endCallOnSessionLoss(
  store: VoiceRoomStore,
  session: StoreApi<{ accessToken: string | undefined }>,
): () => void {
  return session.subscribe((state, previous) => {
    if (previous.accessToken !== undefined && state.accessToken === undefined) {
      void store.getState().leave();
    }
  });
}

import { type Participant, ParticipantEvent, type Room, RoomEvent } from 'livekit-client';
import { useMemo, useSyncExternalStore } from 'react';

/**
 * Who is in the voice room (UL-444), read straight from the LiveKit `Room`: the call store keeps
 * only what the room does not know (STACK §3.3). Identity is the user id and the name is the
 * user's display name, both set by the api's token (UL-441).
 */
export interface VoiceParticipant {
  identity: string;
  name: string;
  isLocal: boolean;
  micEnabled: boolean;
  participant: Participant;
}

/**
 * Room events that change the list or a row's microphone icon. Speaking is not here: it changes
 * several times a second and is read per row (`useIsSpeaking`), so the list does not re-render.
 */
const LIST_EVENTS = [
  RoomEvent.ParticipantConnected,
  RoomEvent.ParticipantDisconnected,
  RoomEvent.ParticipantNameChanged,
  RoomEvent.TrackPublished,
  RoomEvent.TrackUnpublished,
  RoomEvent.TrackMuted,
  RoomEvent.TrackUnmuted,
  RoomEvent.LocalTrackPublished,
  RoomEvent.LocalTrackUnpublished,
] as const;

const collator = new Intl.Collator(undefined, { sensitivity: 'base' });

/** The token's name; a token without one (empty or missing) falls back to the identity. */
function displayName(participant: Participant): string {
  const name = participant.name ?? '';
  return name === '' ? participant.identity : name;
}

/** The local participant first, then the others by name. */
export function readParticipants(room: Room): VoiceParticipant[] {
  const toEntry = (participant: Participant, isLocal: boolean): VoiceParticipant => ({
    identity: participant.identity,
    name: displayName(participant),
    isLocal,
    micEnabled: participant.isMicrophoneEnabled,
    participant,
  });
  const others = [...room.remoteParticipants.values()]
    .map((participant) => toEntry(participant, false))
    .sort((a, b) => collator.compare(a.name, b.name));
  return [toEntry(room.localParticipant, true), ...others];
}

interface Source<T> {
  subscribe: (onChange: () => void) => () => void;
  getSnapshot: () => T;
}

const noParticipants: VoiceParticipant[] = [];
const emptySource: Source<VoiceParticipant[]> = {
  subscribe: () => () => undefined,
  getSnapshot: () => noParticipants,
};

function participantsSource(room: Room): Source<VoiceParticipant[]> {
  // The snapshot is rebuilt on an event, never in getSnapshot: useSyncExternalStore needs the
  // same array back until something changed.
  let list = readParticipants(room);
  return {
    subscribe: (onChange) => {
      const refresh = () => {
        list = readParticipants(room);
        onChange();
      };
      // Catch what changed between the first read and the subscription; React compares the
      // snapshot again after subscribing, so no onChange is needed here.
      list = readParticipants(room);
      for (const event of LIST_EVENTS) room.on(event, refresh);
      return () => {
        for (const event of LIST_EVENTS) room.off(event, refresh);
      };
    },
    getSnapshot: () => list,
  };
}

/** The room's participants, updated on join, leave, rename and mute; empty without a room. */
export function useVoiceParticipants(room: Room | null): VoiceParticipant[] {
  const source = useMemo(() => (room ? participantsSource(room) : emptySource), [room]);
  return useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
}

/** Whether this participant is speaking now; re-renders only the component that asks. */
export function useIsSpeaking(participant: Participant): boolean {
  const subscribe = useMemo(
    () => (onChange: () => void) => {
      participant.on(ParticipantEvent.IsSpeakingChanged, onChange);
      return () => {
        participant.off(ParticipantEvent.IsSpeakingChanged, onChange);
      };
    },
    [participant],
  );
  const read = () => participant.isSpeaking;
  return useSyncExternalStore(subscribe, read, read);
}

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

/** The token's name; a token without one (empty or missing) falls back to the identity. */
function displayName(participant: Participant): string {
  const name = participant.name ?? '';
  return name === '' ? participant.identity : name;
}

/** The local participant first, then the others by name in the UI language. */
export function readParticipants(room: Room, collator: Intl.Collator): VoiceParticipant[] {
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

function sameEntries(a: VoiceParticipant[], b: VoiceParticipant[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => {
      const other = b[index];
      return (
        entry.participant === other?.participant &&
        entry.name === other.name &&
        entry.isLocal === other.isLocal &&
        entry.micEnabled === other.micEnabled
      );
    })
  );
}

function participantsSource(room: Room, collator: Intl.Collator): Source<VoiceParticipant[]> {
  // The snapshot is rebuilt on an event, never in getSnapshot: useSyncExternalStore needs the
  // same array back until something changed. An event that changed nothing visible (a video
  // track, a reconnect) keeps the old array, so nothing re-renders.
  let list = readParticipants(room, collator);
  const reread = () => {
    const next = readParticipants(room, collator);
    if (sameEntries(list, next)) return false;
    list = next;
    return true;
  };
  return {
    subscribe: (onChange) => {
      const refresh = () => {
        if (reread()) onChange();
      };
      // Catch what changed between the first read and the subscription; React compares the
      // snapshot again after subscribing, so no onChange is needed here.
      reread();
      for (const event of LIST_EVENTS) room.on(event, refresh);
      return () => {
        for (const event of LIST_EVENTS) room.off(event, refresh);
      };
    },
    getSnapshot: () => list,
  };
}

/**
 * The room's participants, updated on join, leave, rename and mute; empty without a room.
 * `locale` is the UI language, which orders the names.
 */
export function useVoiceParticipants(room: Room | null, locale: string): VoiceParticipant[] {
  const source = useMemo(
    () =>
      room
        ? participantsSource(room, new Intl.Collator(locale, { sensitivity: 'base' }))
        : emptySource,
    [room, locale],
  );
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

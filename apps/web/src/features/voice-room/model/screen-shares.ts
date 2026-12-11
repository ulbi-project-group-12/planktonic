import { type Participant, type RemoteTrack, type Room, RoomEvent, Track } from 'livekit-client';
import { useMemo, useSyncExternalStore } from 'react';

/**
 * Screens other participants share in the room (UL-446), read from the LiveKit `Room`. Our own
 * share is not listed: the sharer sees their screen already, and the controls say it is on.
 */
export interface ScreenShare {
  identity: string;
  name: string;
  track: RemoteTrack;
}

/**
 * Events that start or end a visible share: subscription, unpublish, mute (a paused share would
 * otherwise freeze on its last frame), a sharer leaving.
 */
const SHARE_EVENTS = [
  RoomEvent.TrackSubscribed,
  RoomEvent.TrackMuted,
  RoomEvent.TrackUnmuted,
  RoomEvent.TrackUnsubscribed,
  RoomEvent.TrackUnpublished,
  RoomEvent.ParticipantDisconnected,
  RoomEvent.ParticipantNameChanged,
] as const;

function displayName(participant: Participant): string {
  const name = participant.name ?? '';
  return name === '' ? participant.identity : name;
}

/**
 * The subscribed screen shares, oldest first, so the newest is last. `order` remembers when
 * each sharer's screen first appeared here; a sharer not in it yet goes last. Shares already
 * running when we join count from our subscription, not from when they started.
 */
export function readScreenShares(room: Room, order: readonly string[]): ScreenShare[] {
  const shares: ScreenShare[] = [];
  for (const participant of room.remoteParticipants.values()) {
    const publication = participant.getTrackPublication(Track.Source.ScreenShare);
    const track = publication?.track;
    if (publication?.isSubscribed && !publication.isMuted && track) {
      shares.push({ identity: participant.identity, name: displayName(participant), track });
    }
  }
  const rank = (identity: string) => {
    const index = order.indexOf(identity);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  return shares.sort((a, b) => rank(a.identity) - rank(b.identity));
}

function sameShares(a: ScreenShare[], b: ScreenShare[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (share, index) =>
        share.track === b[index]?.track &&
        share.identity === b[index].identity &&
        share.name === b[index].name,
    )
  );
}

interface Source {
  subscribe: (onChange: () => void) => () => void;
  getSnapshot: () => ScreenShare[];
}

const noShares: ScreenShare[] = [];
const emptySource: Source = { subscribe: () => () => undefined, getSnapshot: () => noShares };

function sharesSource(room: Room): Source {
  let order: string[] = [];
  let list: ScreenShare[] = noShares;
  const reread = () => {
    const current = readScreenShares(room, order);
    // Keep the arrival order of the sharers still on screen, newcomers at the end.
    const ids = current.map((share) => share.identity);
    order = [...order.filter((id) => ids.includes(id)), ...ids.filter((id) => !order.includes(id))];
    const next = readScreenShares(room, order);
    if (sameShares(list, next)) return false;
    list = next;
    return true;
  };
  reread();
  return {
    subscribe: (onChange) => {
      const refresh = () => {
        if (reread()) onChange();
      };
      reread();
      for (const event of SHARE_EVENTS) room.on(event, refresh);
      return () => {
        for (const event of SHARE_EVENTS) room.off(event, refresh);
      };
    },
    getSnapshot: () => list,
  };
}

/** Other participants' screen shares, oldest first; empty without a room. */
export function useScreenShares(room: Room | null): ScreenShare[] {
  const source = useMemo(() => (room ? sharesSource(room) : emptySource), [room]);
  return useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
}

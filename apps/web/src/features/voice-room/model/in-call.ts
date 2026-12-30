import { useState } from 'react';
import { useStore } from 'zustand';
import { getVoiceRoomStore, type VoiceRoomStore } from './voice-room-store';

/**
 * Whether this tab is in the call of this channel (connected or reconnecting), for UI outside
 * the voice room that belongs to a running call, such as the call summary (UL-448).
 */
export function useIsInVoiceCall(channelId: string, store?: VoiceRoomStore): boolean {
  // getVoiceRoomStore touches `window`: create it on first render in the browser only.
  const [voiceStore] = useState(() => store ?? getVoiceRoomStore());
  return useStore(
    voiceStore,
    (s) => s.channelId === channelId && (s.status === 'connected' || s.status === 'reconnecting'),
  );
}

/** Whether this tab is still joining this channel's call: what a running call adds is not there yet. */
export function useIsJoiningVoiceCall(channelId: string, store?: VoiceRoomStore): boolean {
  const [voiceStore] = useState(() => store ?? getVoiceRoomStore());
  return useStore(voiceStore, (s) => s.channelId === channelId && s.status === 'connecting');
}

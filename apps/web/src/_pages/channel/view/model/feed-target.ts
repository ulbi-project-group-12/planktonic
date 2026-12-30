import { useState } from 'react';

/** Go to a message of the channel; a new `nonce` repeats the request for the same message. */
export interface JumpRequest {
  channelId: string;
  messageId: string;
  nonce: number;
}

/** The message that the feed has to show. */
export interface FeedTarget {
  /** Another one for every request, also for the same message again. */
  key: string;
  messageId: string;
  /** Chosen among the pins. A link also stays in the address, and its message stays marked. */
  isPin: boolean;
  /** A link pressed once more while its address is open (UL-1080). */
  isRepeated: boolean;
}

interface Asked {
  channelId: string;
  /** What the address names: the message of a link, or the place of a search hit. */
  linkedId: string | null;
  hitSeq: string | null;
  request: JumpRequest | null;
  /** Presses of a link to the address that is already open. */
  presses: number;
}

export interface AskedState extends Asked {
  /** The pin that was chosen after the address last changed. */
  pin: JumpRequest | null;
  /** The press that asked for the open address again, after everything else. */
  repeat: number | null;
}

/** Whoever asked last wins: a pin over the address the channel was opened with, and a new address
 * over the pin, also the same one pressed again. A pin of another channel, or one chosen before this
 * feed was there, is over. */
export function nextAsked(state: AskedState | null, asked: Asked): AskedState {
  if (state?.channelId !== asked.channelId) return { ...asked, pin: null, repeat: null };
  const { linkedId, hitSeq, request, presses } = asked;
  if (request !== state.request && request?.channelId === asked.channelId) {
    return { ...asked, pin: request, repeat: null };
  }
  if (linkedId !== state.linkedId || hitSeq !== state.hitSeq) {
    return { ...asked, pin: null, repeat: null };
  }
  if (presses !== state.presses && (linkedId !== null || hitSeq !== null)) {
    return { ...asked, pin: null, repeat: presses };
  }
  if (request === state.request && presses === state.presses) return state;
  return { ...asked, pin: state.pin, repeat: state.repeat };
}

/**
 * The message the reader asked the feed for: a pin chosen in the panel (UL-248) or a `?message=`
 * link (UL-250), one path for both (UL-865). `target` is `null` when the address names none or a
 * search hit, which opens its window by itself; `hitRepeat` changes with each further press of a link
 * to that hit.
 */
export function useFeedTarget(asked: Asked): {
  target: FeedTarget | null;
  hitRepeat: number | null;
} {
  const [state, setState] = useState(() => nextAsked(null, asked));
  const current = nextAsked(state, asked);
  if (current !== state) setState(current);
  const { channelId, linkedId, hitSeq, pin, repeat } = current;
  if (pin) {
    const { messageId, nonce } = pin;
    const key = `${channelId}:${messageId}:pin-${String(nonce)}`;
    return { target: { key, messageId, isPin: true, isRepeated: false }, hitRepeat: null };
  }
  if (hitSeq !== null) return { target: null, hitRepeat: repeat };
  if (linkedId === null) return { target: null, hitRepeat: null };
  const isRepeated = repeat !== null;
  const key = `${channelId}:${linkedId}${isRepeated ? `:again-${String(repeat)}` : ''}`;
  return { target: { key, messageId: linkedId, isPin: false, isRepeated }, hitRepeat: null };
}

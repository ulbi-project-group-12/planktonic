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
}

interface Asked {
  channelId: string;
  /** What the address names: the message of a link, or the place of a search hit. */
  linkedId: string | null;
  hitSeq: string | null;
  request: JumpRequest | null;
}

export interface AskedState extends Asked {
  /** The pin that was chosen after the address last changed. */
  pin: JumpRequest | null;
}

/** Whoever asked last wins: a pin over the address the channel was opened with, and a new address
 * over the pin. A pin of another channel, or one chosen before this feed was there, is over. */
export function nextAsked(state: AskedState | null, asked: Asked): AskedState {
  if (state?.channelId !== asked.channelId) return { ...asked, pin: null };
  const { linkedId, hitSeq, request } = asked;
  if (request !== state.request && request?.channelId === asked.channelId) {
    return { ...asked, pin: request };
  }
  if (linkedId !== state.linkedId || hitSeq !== state.hitSeq) return { ...asked, pin: null };
  return request === state.request ? state : { ...asked, pin: state.pin };
}

/**
 * The message the reader asked the feed for: a pin chosen in the panel (UL-248) or a `?message=`
 * link (UL-250), one path for both (UL-865). `null` when the address names none or a search hit,
 * which opens its window by itself.
 */
export function useFeedTarget(asked: Asked): FeedTarget | null {
  const [state, setState] = useState(() => nextAsked(null, asked));
  const current = nextAsked(state, asked);
  if (current !== state) setState(current);
  const { channelId, linkedId, hitSeq, pin } = current;
  if (pin) {
    const { messageId, nonce } = pin;
    return { key: `${channelId}:${messageId}:pin-${String(nonce)}`, messageId, isPin: true };
  }
  if (linkedId === null || hitSeq !== null) return null;
  return { key: `${channelId}:${linkedId}`, messageId: linkedId, isPin: false };
}

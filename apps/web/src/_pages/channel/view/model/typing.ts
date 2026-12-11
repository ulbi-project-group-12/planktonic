'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MESSAGE_NEW_EVENT,
  MessageNewEvent,
  TYPING_EVENT,
  TYPING_EXPIRES_AFTER_MS,
  TYPING_SEND_INTERVAL_MS,
  TypingEvent,
} from '@app/contracts';
import { type AppSocket, getSocket } from '@/shared/api';

/**
 * The typing indicator (UL-241, server side UL-240). Who is typing is UI state, not server data
 * (STACK §3.3): it lives in the open channel's component, is never cached and never caught up
 * after a reconnect. The sender throttles, the receiver expires:
 *
 * - while the user types, `typing` goes out at most once per {@link TYPING_SEND_INTERVAL_MS}
 *   (a throttle, not a debounce: a debounce would wait for a pause and stay silent while the
 *   user keeps typing);
 * - a receiver shows a user for {@link TYPING_EXPIRES_AFTER_MS} after their last `typing`, and
 *   drops them at once when their `message:new` arrives in the channel. There is no "stopped"
 *   event.
 */

// --- Sender --------------------------------------------------------------------------------------

export interface TypingThrottle {
  /** The user typed: sends `typing` unless one went out within the interval. */
  typed(): void;
  /** The message was sent: the next keystroke may send at once. */
  reset(): void;
}

export function createTypingThrottle(
  send: () => boolean,
  now: () => number = Date.now,
  intervalMs: number = TYPING_SEND_INTERVAL_MS,
): TypingThrottle {
  let lastSentAt: number | undefined;
  return {
    typed() {
      const at = now();
      if (lastSentAt !== undefined && at - lastSentAt < intervalMs) return;
      // Not sent (offline): nothing to throttle, the next keystroke tries again.
      if (send()) lastSentAt = at;
    },
    reset() {
      lastSentAt = undefined;
    },
  };
}

/**
 * Whether a change of the draft is the user typing (UL-241). The edit's own kind decides when the
 * browser reports it (`InputEvent.inputType`): any insertion counts, also one that replaces a
 * selection with shorter or equal text; a deletion, a cut or an undo does not. Without a kind (a
 * synthetic change) a longer draft counts. A draft left blank is never typing.
 */
export function isTypingChange(
  inputType: string | undefined,
  previous: string,
  next: string,
): boolean {
  if (next.trim() === '') return false;
  if (inputType === undefined || inputType === '') return next.length > previous.length;
  return inputType.startsWith('insert');
}

/**
 * The composer's side: `typed()` on every change that adds text, `sent()` after a submit. Over an
 * offline socket nothing is sent or queued: a stale "typing" delivered after a reconnect would be
 * wrong, so `volatile` here too.
 */
export function useTypingSender(
  channelId: string,
  socketOf: () => Pick<AppSocket, 'connected' | 'volatile'> = getSocket,
): { typed: () => void; sent: () => void } {
  const throttleRef = useRef<TypingThrottle | null>(null);
  useEffect(() => {
    throttleRef.current = createTypingThrottle(() => {
      const socket = socketOf();
      if (!socket.connected) return false;
      socket.volatile.emit(TYPING_EVENT, { channelId });
      return true;
    });
    return () => {
      throttleRef.current = null;
    };
  }, [channelId, socketOf]);
  const typed = useCallback(() => throttleRef.current?.typed(), []);
  const sent = useCallback(() => throttleRef.current?.reset(), []);
  return { typed, sent };
}

// --- Receiver ------------------------------------------------------------------------------------

/** Who is typing in one channel: user id → when their indicator expires (ms). */
export type Typists = ReadonlyMap<string, number>;

export function addTypist(
  typists: Typists,
  userId: string,
  now: number,
  ttlMs: number = TYPING_EXPIRES_AFTER_MS,
): Typists {
  const next = new Map(typists);
  // Re-inserted, so the map keeps the order in which people (re)started typing.
  next.delete(userId);
  next.set(userId, now + ttlMs);
  return next;
}

export function removeTypist(typists: Typists, userId: string): Typists {
  if (!typists.has(userId)) return typists;
  const next = new Map(typists);
  next.delete(userId);
  return next;
}

export function dropExpired(typists: Typists, now: number): Typists {
  let next: Map<string, number> | undefined;
  for (const [userId, expiresAt] of typists) {
    if (expiresAt > now) continue;
    next ??= new Map(typists);
    next.delete(userId);
  }
  return next ?? typists;
}

/** When the next indicator expires, or undefined when nobody is typing. */
export function nextExpiry(typists: Typists): number | undefined {
  let soonest: number | undefined;
  for (const expiresAt of typists.values()) {
    if (soonest === undefined || expiresAt < soonest) soonest = expiresAt;
  }
  return soonest;
}

/**
 * The ids of the people typing in `channelId` right now, earliest first, never the current user.
 * Starts empty for every channel and after a remount.
 */
export function useTypingUsers(
  channelId: string,
  currentUserId: string | undefined,
  socketOf: () => Pick<AppSocket, 'on' | 'off'> = getSocket,
  now: () => number = Date.now,
): string[] {
  const [state, setState] = useState<{ channelId: string; typists: Typists }>(() => ({
    channelId,
    typists: EMPTY,
  }));
  // A different channel starts empty in the same render, not one render later.
  const typists = state.channelId === channelId ? state.typists : EMPTY;

  useEffect(() => {
    const update = (change: (typists: Typists) => Typists) => {
      setState((previous) => {
        const base = previous.channelId === channelId ? previous.typists : EMPTY;
        const next = change(base);
        return next === base && previous.channelId === channelId
          ? previous
          : { channelId, typists: next };
      });
    };
    const onTyping = (payload: unknown) => {
      const event = TypingEvent.safeParse(payload);
      if (!event.success || event.data.channelId !== channelId) return;
      if (event.data.userId === currentUserId) return;
      update((current) => addTypist(current, event.data.userId, now()));
    };
    const onMessage = (payload: unknown) => {
      const event = MessageNewEvent.safeParse(payload);
      if (!event.success || event.data.message.channelId !== channelId) return;
      update((current) => removeTypist(current, event.data.message.authorId));
    };
    const socket = socketOf();
    socket.on(TYPING_EVENT, onTyping);
    socket.on(MESSAGE_NEW_EVENT, onMessage);
    return () => {
      socket.off(TYPING_EVENT, onTyping);
      socket.off(MESSAGE_NEW_EVENT, onMessage);
    };
  }, [channelId, currentUserId, socketOf, now]);

  // One timer for the soonest expiry; each change re-arms it.
  const expiry = nextExpiry(typists);
  useEffect(() => {
    if (expiry === undefined) return;
    const timer = setTimeout(
      () => {
        setState((previous) => {
          if (previous.channelId !== channelId) return previous;
          const next = dropExpired(previous.typists, now());
          return next === previous.typists ? previous : { channelId, typists: next };
        });
      },
      Math.max(0, expiry - now()),
    );
    return () => {
      clearTimeout(timer);
    };
  }, [expiry, channelId, now]);

  return [...typists.keys()];
}

const EMPTY: Typists = new Map();

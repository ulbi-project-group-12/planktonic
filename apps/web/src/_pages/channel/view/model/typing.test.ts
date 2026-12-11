import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MESSAGE_NEW_EVENT,
  TYPING_EVENT,
  TYPING_EXPIRES_AFTER_MS,
  TYPING_SEND_INTERVAL_MS,
} from '@app/contracts';
import type { AppSocket } from '@/shared/api';
import {
  addTypist,
  createTypingThrottle,
  dropExpired,
  isTypingChange,
  nextExpiry,
  removeTypist,
  useTypingSender,
  useTypingUsers,
} from './typing';

const CHANNEL = '0193b3a0-7c1e-7000-8000-00000000000a';
const OTHER_CHANNEL = '0193b3a0-7c1e-7000-8000-00000000000b';
const ME = '0193b3a0-7c1e-7000-8000-000000000001';
const ADA = '0193b3a0-7c1e-7000-8000-000000000002';
const BOB = '0193b3a0-7c1e-7000-8000-000000000003';

describe('createTypingThrottle (UL-241)', () => {
  it('sends at most once per interval while the user keeps typing', () => {
    let now = 0;
    const send = vi.fn(() => true);
    const throttle = createTypingThrottle(send, () => now);

    throttle.typed();
    now = 1_000;
    throttle.typed();
    now = TYPING_SEND_INTERVAL_MS - 1;
    throttle.typed();
    expect(send).toHaveBeenCalledTimes(1);

    now = TYPING_SEND_INTERVAL_MS;
    throttle.typed();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('sends at once after a reset (the message was sent)', () => {
    let now = 0;
    const send = vi.fn(() => true);
    const throttle = createTypingThrottle(send, () => now);
    throttle.typed();
    now = 500;
    throttle.reset();
    throttle.typed();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('tries again on the next keystroke when nothing could be sent', () => {
    let connected = false;
    const send = vi.fn(() => connected);
    const throttle = createTypingThrottle(send, () => 0);
    throttle.typed();
    connected = true;
    throttle.typed();
    throttle.typed();
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('isTypingChange (UL-241)', () => {
  it('counts any insertion, also one that replaces a selection with shorter text', () => {
    expect(isTypingChange('insertText', '', 'h')).toBe(true);
    expect(isTypingChange('insertText', 'a cat', 'a dog')).toBe(true);
    expect(isTypingChange('insertReplacementText', 'a long word', 'a w')).toBe(true);
    expect(isTypingChange('insertFromPaste', 'x', 'y')).toBe(true);
  });

  it('does not count deleting, cutting or undoing', () => {
    expect(isTypingChange('deleteContentBackward', 'hello', 'hell')).toBe(false);
    expect(isTypingChange('deleteByCut', 'hello', 'he')).toBe(false);
    expect(isTypingChange('historyUndo', 'he', 'hello')).toBe(false);
  });

  it('never counts a blank draft', () => {
    expect(isTypingChange('insertText', '', ' ')).toBe(false);
    expect(isTypingChange(undefined, '', '  ')).toBe(false);
  });

  it('falls back to a longer draft when the edit has no kind', () => {
    expect(isTypingChange(undefined, 'he', 'hey')).toBe(true);
    expect(isTypingChange(undefined, 'hey', 'he')).toBe(false);
    expect(isTypingChange('', 'he', 'hey')).toBe(true);
  });
});

describe('typists', () => {
  it('expire after the window, and a new event extends it', () => {
    let typists = addTypist(new Map(), ADA, 0);
    typists = addTypist(typists, BOB, 1_000);
    expect(nextExpiry(typists)).toBe(TYPING_EXPIRES_AFTER_MS);

    typists = addTypist(typists, ADA, 2_000);
    expect([...typists.keys()]).toEqual([BOB, ADA]);
    expect(nextExpiry(typists)).toBe(1_000 + TYPING_EXPIRES_AFTER_MS);

    typists = dropExpired(typists, 1_000 + TYPING_EXPIRES_AFTER_MS);
    expect([...typists.keys()]).toEqual([ADA]);
    expect(nextExpiry(removeTypist(typists, ADA))).toBeUndefined();
  });

  it('keeps the same map when nothing changes', () => {
    const typists = addTypist(new Map(), ADA, 0);
    expect(removeTypist(typists, BOB)).toBe(typists);
    expect(dropExpired(typists, 1)).toBe(typists);
  });
});

/** A socket whose listeners the test calls, as the server would. */
function fakeSocket() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const emit = vi.fn();
  const socket = {
    connected: true,
    volatile: { emit },
    on: vi.fn((event: string, listener: (payload: unknown) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    }),
    off: vi.fn((event: string, listener: (payload: unknown) => void) => {
      listeners.get(event)?.delete(listener);
    }),
  };
  const deliver = (event: string, payload: unknown) => {
    act(() => {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    });
  };
  return { socket, emit, deliver, listeners };
}

function messageNew(channelId: string, authorId: string) {
  return {
    message: {
      id: '0193b3a0-7c1e-7000-8000-0000000000f1',
      seq: '1',
      channelId,
      authorId,
      clientMsgId: '0193b3a0-7c1e-7000-8000-0000000000f2',
      body: 'hi',
      createdAt: '2026-12-10T10:00:00.000Z',
      version: 1,
      editedAt: null,
      deletedAt: null,
      deletedByModerator: false,
    },
  };
}

describe('useTypingUsers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function render(channelId = CHANNEL) {
    const fake = fakeSocket();
    const socketOf = () => fake.socket as unknown as AppSocket;
    const hook = renderHook(
      ({ channel }: { channel: string }) => useTypingUsers(channel, ME, socketOf),
      { initialProps: { channel: channelId } },
    );
    return { ...fake, hook };
  }

  it('shows a typist of this channel until ~5 s pass without a new event', () => {
    const { deliver, hook } = render();
    deliver(TYPING_EVENT, { channelId: CHANNEL, userId: ADA });
    expect(hook.result.current).toEqual([ADA]);

    act(() => {
      vi.advanceTimersByTime(TYPING_EXPIRES_AFTER_MS - 1_000);
    });
    deliver(TYPING_EVENT, { channelId: CHANNEL, userId: ADA });
    act(() => {
      vi.advanceTimersByTime(TYPING_EXPIRES_AFTER_MS - 1);
    });
    expect(hook.result.current).toEqual([ADA]);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(hook.result.current).toEqual([]);
  });

  it('drops a typist at once when their message arrives in this channel', () => {
    const { deliver, hook } = render();
    deliver(TYPING_EVENT, { channelId: CHANNEL, userId: ADA });
    deliver(TYPING_EVENT, { channelId: CHANNEL, userId: BOB });
    deliver(MESSAGE_NEW_EVENT, messageNew(OTHER_CHANNEL, ADA));
    expect(hook.result.current).toEqual([ADA, BOB]);

    deliver(MESSAGE_NEW_EVENT, messageNew(CHANNEL, ADA));
    expect(hook.result.current).toEqual([BOB]);
  });

  it('ignores other channels, the current user and malformed events', () => {
    const { deliver, hook } = render();
    deliver(TYPING_EVENT, { channelId: OTHER_CHANNEL, userId: ADA });
    deliver(TYPING_EVENT, { channelId: CHANNEL, userId: ME });
    deliver(TYPING_EVENT, { channelId: CHANNEL });
    deliver(TYPING_EVENT, 'typing');
    expect(hook.result.current).toEqual([]);
  });

  it('starts empty in another channel and stops listening on unmount', () => {
    const { deliver, hook, listeners } = render();
    deliver(TYPING_EVENT, { channelId: CHANNEL, userId: ADA });
    hook.rerender({ channel: OTHER_CHANNEL });
    expect(hook.result.current).toEqual([]);

    hook.unmount();
    expect(listeners.get(TYPING_EVENT)?.size).toBe(0);
    expect(listeners.get(MESSAGE_NEW_EVENT)?.size).toBe(0);
  });
});

describe('useTypingSender', () => {
  it('emits volatile typing for its channel, throttled, and only while connected', () => {
    vi.useFakeTimers();
    try {
      const { socket, emit } = fakeSocket();
      const socketOf = () => socket as unknown as AppSocket;
      const { result } = renderHook(() => useTypingSender(CHANNEL, socketOf));

      result.current.typed();
      result.current.typed();
      expect(emit).toHaveBeenCalledExactlyOnceWith(TYPING_EVENT, { channelId: CHANNEL });

      result.current.sent();
      socket.connected = false;
      result.current.typed();
      expect(emit).toHaveBeenCalledOnce();

      socket.connected = true;
      result.current.typed();
      expect(emit).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

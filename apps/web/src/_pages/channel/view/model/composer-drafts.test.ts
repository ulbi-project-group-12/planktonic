import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionStore } from '@/shared/api';
import {
  addPendingChannelSend,
  failPendingChannelSend,
  resetComposerDrafts,
  retryPendingChannelSend,
  setChannelDraft,
  useComposerDraft,
  usePendingChannelSends,
} from './composer-drafts';

// Sign-in bumps the session generation inside shared/api; the test drives it directly.
const session = vi.hoisted(() => ({ generation: 0 }));
vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/api')>()),
  getSessionGeneration: () => session.generation,
}));

const CHANNEL_A = 'channel-a';
const CHANNEL_B = 'channel-b';
const ROW = { clientMsgId: 'id-a', body: 'hi', createdAt: 1, status: 'pending' } as const;

describe('composer-drafts store', () => {
  beforeEach(() => {
    resetComposerDrafts();
  });

  it('starts with an empty draft for any channel', () => {
    const { result } = renderHook(() => useComposerDraft(CHANNEL_A));
    expect(result.current).toBe('');
  });

  it('stores and returns a draft per channel', () => {
    const { result: draftA } = renderHook(() => useComposerDraft(CHANNEL_A));
    const { result: draftB } = renderHook(() => useComposerDraft(CHANNEL_B));

    act(() => {
      setChannelDraft(CHANNEL_A, 'draft A');
      setChannelDraft(CHANNEL_B, 'draft B');
    });

    expect(draftA.current).toBe('draft A');
    expect(draftB.current).toBe('draft B');
  });

  it('updates an existing draft', () => {
    const { result: draft } = renderHook(() => useComposerDraft(CHANNEL_A));

    act(() => {
      setChannelDraft(CHANNEL_A, 'first');
    });
    expect(draft.current).toBe('first');

    act(() => {
      setChannelDraft(CHANNEL_A, 'second');
    });
    expect(draft.current).toBe('second');
  });

  it('clears only the requested channel draft', () => {
    const { result: draftA } = renderHook(() => useComposerDraft(CHANNEL_A));
    const { result: draftB } = renderHook(() => useComposerDraft(CHANNEL_B));

    act(() => {
      setChannelDraft(CHANNEL_A, 'draft A');
      setChannelDraft(CHANNEL_B, 'draft B');
      setChannelDraft(CHANNEL_A, '');
    });

    expect(draftA.current).toBe('');
    expect(draftB.current).toBe('draft B');
  });

  it('reset drops every draft', () => {
    const { result: draftA } = renderHook(() => useComposerDraft(CHANNEL_A));
    const { result: draftB } = renderHook(() => useComposerDraft(CHANNEL_B));

    act(() => {
      setChannelDraft(CHANNEL_A, 'draft A');
      setChannelDraft(CHANNEL_B, 'draft B');
      resetComposerDrafts();
    });

    expect(draftA.current).toBe('');
    expect(draftB.current).toBe('');
  });

  it('keeps drafts when the access token is refreshed within the same session', () => {
    act(() => {
      sessionStore.setState({ accessToken: 'token-1' });
    });
    const { result: draft } = renderHook(() => useComposerDraft(CHANNEL_A));

    act(() => {
      setChannelDraft(CHANNEL_A, 'draft A');
      sessionStore.setState({ accessToken: 'token-2' });
    });

    expect(draft.current).toBe('draft A');
  });

  it('clears drafts and pending sends when the session ends', () => {
    act(() => {
      sessionStore.setState({ accessToken: 'token-1' });
    });
    const { result: draft } = renderHook(() => useComposerDraft(CHANNEL_A));
    const { result: sends } = renderHook(() => usePendingChannelSends(CHANNEL_A));

    act(() => {
      setChannelDraft(CHANNEL_A, 'draft A');
      addPendingChannelSend(CHANNEL_A, ROW);
      sessionStore.setState({ accessToken: undefined });
    });

    expect(draft.current).toBe('');
    expect(sends.current).toEqual([]);
  });

  it('clears drafts when a new session starts', () => {
    const { result: draft } = renderHook(() => useComposerDraft(CHANNEL_A));

    act(() => {
      setChannelDraft(CHANNEL_A, 'draft A');
      session.generation += 1;
      sessionStore.setState({ accessToken: 'token-other-user' });
    });

    expect(draft.current).toBe('');
  });
});

describe('pending channel sends', () => {
  beforeEach(() => {
    resetComposerDrafts();
  });

  it('does not re-render a pending-sends reader when only a draft changes', () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return usePendingChannelSends(CHANNEL_A);
    });
    const empty = result.current;

    act(() => {
      setChannelDraft(CHANNEL_A, 'typing');
      setChannelDraft(CHANNEL_A, 'typing more');
    });

    expect(renders).toBe(1);
    expect(result.current).toBe(empty);
  });

  it('turns a failed send pending only once, so a double Retry starts one request', () => {
    const { result } = renderHook(() => usePendingChannelSends(CHANNEL_A));
    act(() => {
      addPendingChannelSend(CHANNEL_A, ROW);
      failPendingChannelSend(CHANNEL_A, 'id-a', { retryable: true, reason: 'network' });
    });

    let first = false;
    let second = true;
    act(() => {
      first = retryPendingChannelSend(CHANNEL_A, 'ID-A');
      second = retryPendingChannelSend(CHANNEL_A, 'id-a');
    });

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(result.current).toEqual([ROW]);
  });

  it('keeps an unknown outcome for the whole send when a later retry fails offline', () => {
    const { result } = renderHook(() => usePendingChannelSends(CHANNEL_A));
    act(() => {
      addPendingChannelSend(CHANNEL_A, ROW);
      failPendingChannelSend(CHANNEL_A, 'id-a', {
        retryable: true,
        reason: 'timeout',
        outcomeUnknown: true,
      });
      retryPendingChannelSend(CHANNEL_A, 'id-a');
      // The retry's own onMutate re-adds the row without the flag.
      addPendingChannelSend(CHANNEL_A, ROW);
      failPendingChannelSend(CHANNEL_A, 'id-a', { retryable: true, reason: 'offline' });
    });

    const row = result.current[0];
    expect(row?.status === 'failed' && row.failure).toEqual({
      retryable: true,
      reason: 'offline',
      outcomeUnknown: true,
    });
  });

  it('keeps a first offline failure deletable', () => {
    const { result } = renderHook(() => usePendingChannelSends(CHANNEL_A));
    act(() => {
      addPendingChannelSend(CHANNEL_A, ROW);
      failPendingChannelSend(CHANNEL_A, 'id-a', { retryable: true, reason: 'offline' });
    });

    const row = result.current[0];
    expect(row?.status === 'failed' && row.failure.outcomeUnknown).toBeUndefined();
  });
});

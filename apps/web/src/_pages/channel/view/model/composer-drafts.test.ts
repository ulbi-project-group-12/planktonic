import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionStore } from '@/shared/api';
import {
  clearChannelClientMsgId,
  clearSubmittedChannelDraft,
  resetComposerDrafts,
  setChannelClientMsgId,
  setChannelDraft,
  useChannelClientMsgId,
  useComposerDraft,
} from './composer-drafts';

// Sign-in bumps the session generation inside shared/api; the test drives it directly.
const session = vi.hoisted(() => ({ generation: 0 }));
vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/api')>()),
  getSessionGeneration: () => session.generation,
}));

const CHANNEL_A = 'channel-a';
const CHANNEL_B = 'channel-b';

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
      setChannelClientMsgId(CHANNEL_A, 'id-a');
      setChannelClientMsgId(CHANNEL_B, 'id-b');
      clearSubmittedChannelDraft(CHANNEL_A, 'id-a');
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

  it('stores and returns a client message id per channel', () => {
    const { result: idA } = renderHook(() => useChannelClientMsgId(CHANNEL_A));
    const { result: idB } = renderHook(() => useChannelClientMsgId(CHANNEL_B));

    act(() => {
      setChannelClientMsgId(CHANNEL_A, 'id-a');
      setChannelClientMsgId(CHANNEL_B, 'id-b');
    });

    expect(idA.current).toBe('id-a');
    expect(idB.current).toBe('id-b');
  });

  it('clears only the requested channel client message id', () => {
    const { result: idA } = renderHook(() => useChannelClientMsgId(CHANNEL_A));
    const { result: idB } = renderHook(() => useChannelClientMsgId(CHANNEL_B));

    act(() => {
      setChannelClientMsgId(CHANNEL_A, 'id-a');
      setChannelClientMsgId(CHANNEL_B, 'id-b');
      clearChannelClientMsgId(CHANNEL_A);
    });

    expect(idA.current).toBeUndefined();
    expect(idB.current).toBe('id-b');
  });

  it('clears the sent draft only while its idempotency key is still stored', () => {
    const { result: draft } = renderHook(() => useComposerDraft(CHANNEL_A));
    const { result: id } = renderHook(() => useChannelClientMsgId(CHANNEL_A));

    act(() => {
      setChannelDraft(CHANNEL_A, 'new draft');
      setChannelClientMsgId(CHANNEL_A, 'id-new');
      clearSubmittedChannelDraft(CHANNEL_A, 'id-old');
    });
    expect(draft.current).toBe('new draft');
    expect(id.current).toBe('id-new');

    act(() => {
      clearSubmittedChannelDraft(CHANNEL_A, 'id-new');
    });
    expect(draft.current).toBe('');
    expect(id.current).toBeUndefined();
  });

  it('keeps drafts when the access token is refreshed within the same session', () => {
    act(() => {
      sessionStore.setState({ accessToken: 'token-1' });
    });
    const { result: draft } = renderHook(() => useComposerDraft(CHANNEL_A));
    const { result: id } = renderHook(() => useChannelClientMsgId(CHANNEL_A));

    act(() => {
      setChannelDraft(CHANNEL_A, 'draft A');
      setChannelClientMsgId(CHANNEL_A, 'id-a');
      sessionStore.setState({ accessToken: 'token-2' });
    });

    expect(draft.current).toBe('draft A');
    expect(id.current).toBe('id-a');
  });

  it('clears drafts and client message ids when the session ends', () => {
    act(() => {
      sessionStore.setState({ accessToken: 'token-1' });
    });
    const { result: draft } = renderHook(() => useComposerDraft(CHANNEL_A));
    const { result: id } = renderHook(() => useChannelClientMsgId(CHANNEL_A));

    act(() => {
      setChannelDraft(CHANNEL_A, 'draft A');
      setChannelClientMsgId(CHANNEL_A, 'id-a');
      sessionStore.setState({ accessToken: undefined });
    });

    expect(draft.current).toBe('');
    expect(id.current).toBeUndefined();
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

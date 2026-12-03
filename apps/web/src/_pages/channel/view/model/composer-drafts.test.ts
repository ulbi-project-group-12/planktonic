import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearChannelDraft,
  resetComposerDrafts,
  setChannelDraft,
  useComposerDraft,
} from './composer-drafts';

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
      clearChannelDraft(CHANNEL_A);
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
});

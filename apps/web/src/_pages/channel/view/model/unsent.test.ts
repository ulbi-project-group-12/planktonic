import { renderHook } from '@testing-library/react';
import { act } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ScheduledMessageResponse, ThreadReplyResponse } from '@app/contracts';
import {
  addPendingChannelSend,
  composerDraftsStore,
  resetComposerDrafts,
  setChannelDraft,
  setChannelMentions,
  setScheduleAttempt,
} from './composer-drafts';
import { changeDiscussionDraft, dropDiscussionDrafts, getDiscussionDraft } from '@/entities/task';
import { setCallSummary, setReplyEdit, setScheduledEdit } from './kept-texts';
import { deleteUnsent, useUnsent } from './unsent';

const CHANNEL = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e71';
const OTHER = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e72';
const KEY = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e73';

const NOTHING = { messages: 0, hasDraft: false };
const TEXT = { messages: 0, hasDraft: true };

const unsent = (channelId = CHANNEL) => renderHook(() => useUnsent(channelId)).result;

const replyEdit = (text: string) => ({
  channelId: CHANNEL,
  reply: { id: KEY, body: 'old' } as ThreadReplyResponse,
  text,
  picks: [],
  initialText: 'old',
  error: null,
  session: 1,
  saving: null,
});
const scheduledEdit = (text: string) => ({
  item: { id: KEY, channelId: CHANNEL, body: `hi <@${OTHER}>` } as ScheduledMessageResponse,
  seen: [],
  isGone: false,
  text,
  picks: [{ label: 'Ann', userId: OTHER }],
  session: 1,
  saving: null,
});

beforeEach(() => {
  resetComposerDrafts();
  for (const id of [CHANNEL, OTHER]) dropDiscussionDrafts(id);
});

describe('what is unsent in a channel (UL-1021)', () => {
  it.each<[string, () => void, object]>([
    [
      'a changed reply',
      () => {
        setReplyEdit(KEY, replyEdit('new'));
      },
      TEXT,
    ],
    [
      'an unchanged reply',
      () => {
        setReplyEdit(KEY, replyEdit('old'));
      },
      NOTHING,
    ],
    [
      'a changed scheduled message',
      () => {
        setScheduledEdit(CHANNEL, KEY, scheduledEdit('hey @Ann'));
      },
      TEXT,
    ],
    [
      'an unchanged scheduled message',
      () => {
        setScheduledEdit(CHANNEL, KEY, scheduledEdit('hi @Ann'));
      },
      NOTHING,
    ],
    [
      'a call summary',
      () => {
        setCallSummary(CHANNEL, 'we agreed');
      },
      TEXT,
    ],
    [
      'a reply on a task card',
      () => {
        changeDiscussionDraft({ channelId: CHANNEL, rootId: KEY }, { text: 'reply' });
      },
      TEXT,
    ],
    [
      'an emptied reply on a task card',
      () => {
        changeDiscussionDraft({ channelId: CHANNEL, rootId: KEY }, { text: ' ' });
      },
      NOTHING,
    ],
  ])('follows %s', (_, change, expected) => {
    const result = unsent();
    const other = unsent(OTHER);
    expect(result.current).toEqual(NOTHING);
    act(change);
    expect(result.current).toEqual(expected);
    expect(other.current).toEqual(NOTHING);
  });

  it('knows the channel however the address spells its id', () => {
    setChannelDraft(CHANNEL.toUpperCase(), 'text');
    expect(unsent().current).toEqual(TEXT);
    setChannelDraft(CHANNEL.toUpperCase(), '');
    setChannelDraft(CHANNEL, 'text');
    expect(unsent(CHANNEL.toUpperCase()).current).toEqual(TEXT);
  });

  it('does not count a message that the server has answered and the feed does not show yet', () => {
    const row = { body: 'hi', createdAt: 1, status: 'pending' } as const;
    addPendingChannelSend(CHANNEL, { ...row, clientMsgId: KEY.toUpperCase() });
    expect(unsent().current.messages).toBe(1);
    composerDraftsStore.setState({ answeredSends: new Set([KEY]) });
    expect(unsent().current.messages).toBe(0);
  });

  it('deletes what belongs to the draft with it, and nothing of another channel', () => {
    const attempt = { clientMsgId: KEY, requests: [], busy: false } as const;
    for (const id of [CHANNEL, OTHER]) {
      setChannelDraft(id, '@Ann');
      setChannelMentions(id, [{ label: 'Ann', userId: OTHER }]);
      setScheduleAttempt(id, attempt);
      changeDiscussionDraft({ channelId: id, rootId: KEY }, { text: 'reply' });
    }
    deleteUnsent(CHANNEL.toUpperCase());
    expect(getDiscussionDraft({ channelId: CHANNEL, rootId: KEY }).text).toBe('');
    expect(getDiscussionDraft({ channelId: OTHER, rootId: KEY }).text).toBe('reply');
    const { drafts, mentions, scheduleAttempts } = composerDraftsStore.getState();
    for (const kept of [drafts, mentions, scheduleAttempts]) {
      expect(Object.keys(kept)).toEqual([OTHER]);
    }
  });
});

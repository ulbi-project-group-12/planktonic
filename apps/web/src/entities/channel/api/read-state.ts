import { type QueryClient, useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import type { ChannelUnread } from '@app/contracts';
import { channelMarkRead, getSessionGeneration, messagesList, sessionStore } from '@/shared/api';
import {
  applyChannelRead,
  findChannelUnread,
  newestLiveForeign,
  noteChannelEnd,
  provenChannelEnd,
  signedInUserId,
} from '../model/unread-cache';
import { createLeftMarks, type LeftMarks } from '../model/left-marks';
import { doubtUnreadCount, reloadUnreadLists } from '../model/unread-reload';

/**
 * Sends a mark and writes the stored state into the cached lists. A message that arrived while the
 * mark was under way may or may not be in the reply's count: where the live events do not settle
 * that, the lists are loaded again, but not for each mark of a chat without a pause (UL-796). The
 * reply to a user who has signed out meanwhile says nothing about the next one's lists: then there
 * is no result.
 */
async function markRead(
  queryClient: QueryClient,
  channelId: string,
  seq: string,
  signal?: AbortSignal,
) {
  const generation = getSessionGeneration();
  const reader = signedInUserId(queryClient);
  const before = newestLiveForeign(queryClient, channelId);
  const state = await channelMarkRead(channelId, { seq }, { signal });
  if (getSessionGeneration() !== generation || signedInUserId(queryClient) !== reader) {
    reloadUnreadLists(queryClient);
    return undefined;
  }
  const open = applyChannelRead(queryClient, state, before);
  if (open.length > 0) doubtUnreadCount(queryClient, channelId, open);
  return state;
}

/**
 * Sends a read mark (`POST /channels/:id/read`, UL-229) and writes the stored state into the
 * cached sidebar lists. When to call it is the channel view's business (`useMarkRead`, UL-231), and so is
 * what to do when it fails: the returned promise rejects. The returned function is stable. A plain request, not a mutation: its state is of no
 * interest to the feed, and subscribing to it would re-render the whole feed on every mark.
 */
export function useSendChannelRead(): (channelId: string, seq: string) => Promise<void> {
  const queryClient = useQueryClient();
  return useCallback(
    async (channelId: string, seq: string) => {
      await markRead(queryClient, channelId, seq);
    },
    [queryClient],
  );
}

/**
 * For a feed whose rows show that the unread count of its channel is old: has the count checked
 * with the server, not at once and not for each call (`doubtUnreadCount`). The returned function is
 * stable.
 */
export function useDoubtUnreadCount(): (channelId: string) => void {
  const queryClient = useQueryClient();
  return useCallback(
    (channelId) => {
      doubtUnreadCount(queryClient, channelId);
    },
    [queryClient],
  );
}

/**
 * Sends a mark from a page that is going away: with `keepalive` the browser finishes the request
 * without it. The token is given here, so that a 401 is final (`apiFetch`): the closing page might
 * start a refresh and not live to get the new cookie, and the old one would end the session.
 */
function sendLastMark(channelId: string, seq: string) {
  const { accessToken = '' } = sessionStore.getState();
  return channelMarkRead(
    channelId,
    { seq },
    { keepalive: true, headers: { Authorization: `Bearer ${accessToken}` } },
  );
}

const leftMarks = new WeakMap<QueryClient, LeftMarks>();

/**
 * Takes over the last mark of a visit when it failed while the reader was leaving the channel
 * (UL-808): it is sent again until the server has it, and once more when the page is closed
 * (`createLeftMarks`). The returned function is stable.
 */
export function useKeepLeftMark(): LeftMarks['keep'] {
  const queryClient = useQueryClient();
  return useCallback(
    (channelId, seq, error) => {
      let marks = leftMarks.get(queryClient);
      if (!marks) {
        marks = createLeftMarks(
          queryClient,
          (id, position, signal) => markRead(queryClient, id, position, signal),
          sendLastMark,
        );
        leftMarks.set(queryClient, marks);
      }
      marks.keep(channelId, seq, error);
    },
    [queryClient],
  );
}

/**
 * Marks the channel read up to the newest message at the press (UL-788, UL-803): what arrives while
 * the requests are under way stays unread. The mark never passes the newest position proven to exist
 * at the press: `loadedEnd`, the newest loaded row, a live event, or what the server had shown
 * (`provenChannelEnd`). The newest message is read fresh, but that answer comes after the press, so
 * it can only lower the mark. Once the mark's reply has counted it, it is proof for the next press:
 * `complete` is false while something is left unread, and `undefined` when the reply does not say.
 * The two requests are one user action and belong to one session: nothing is marked or remembered
 * for whoever signed in meanwhile.
 */
export function useMarkChannelEndRead() {
  const queryClient = useQueryClient();
  return useMutation({
    // Offline it fails at once. Paused, it would choose the newest message only when the network is
    // back, and mark what arrived after the press.
    networkMode: 'always',
    mutationFn: async ({
      channelId,
      loadedEnd,
    }: {
      channelId: string;
      loadedEnd?: string;
    }): Promise<{ complete: boolean | undefined }> => {
      const generation = getSessionGeneration();
      const loaded = BigInt(loadedEnd ?? 0);
      const proven = provenChannelEnd(queryClient, channelId);
      const bound = loaded > proven ? loaded : proven;
      const page = await messagesList(channelId, { limit: '1' });
      if (getSessionGeneration() !== generation) {
        throw new Error('The session that asked for the mark has ended');
      }
      const last = page.messages.at(-1);
      if (!last) throw new Error('Cannot mark an empty channel read');
      const newest = BigInt(last.seq);
      const end = newest < bound ? newest : bound;
      const read = BigInt(findChannelUnread(queryClient, channelId)?.lastReadSeq ?? 0);
      if (newest <= read) return { complete: true };
      // Nothing was proven beyond the pointer: the next press knows the end.
      if (end <= read) {
        noteChannelEnd(queryClient, channelId, newest);
        return { complete: false };
      }
      const state: Partial<ChannelUnread> | undefined = await markRead(
        queryClient,
        channelId,
        end.toString(),
      );
      if (!state) throw new Error('The session that asked for the mark has ended');
      // Not before the reply: until then the count on screen may not include it, and a press after
      // a failed mark must not read what the person was not told of (UL-796).
      noteChannelEnd(queryClient, channelId, newest);
      // The count also knows what arrived after the lookup, and leaves out the user's own messages.
      // What arrived after the server had counted is unread as well.
      if (newestLiveForeign(queryClient, channelId) > end) return { complete: false };
      // An older api sends no count: a message whose event is still on its way may be unread.
      return { complete: state.unreadCount === undefined ? undefined : state.unreadCount === 0 };
    },
  });
}

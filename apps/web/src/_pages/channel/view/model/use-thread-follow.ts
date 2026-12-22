import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { MessageResponse, ThreadReplyResponse } from '@app/contracts';
import { loadThreadToEnd } from './thread';
import { followsAfterScroll, isAtVeryEnd, isNearEnd, newReplyCount } from './thread-follow';

/**
 * How long after a press the panel may move again. The click of a tap comes a moment after its
 * `pointerup` and goes to whatever is under the finger then.
 */
const RELEASE_MS = 100;
/** The ends of a press. A context menu or another window can take the `pointerup` away. */
const RELEASE_EVENTS = ['pointerup', 'pointercancel', 'contextmenu', 'blur'] as const;

interface ThreadFollowOptions {
  channelId: string;
  rootId: string;
  /** Undefined until the thread is loaded. */
  root: MessageResponse | undefined;
  replies: readonly ThreadReplyResponse[];
  hasNextPage: boolean;
  /** How many rows the list shows, unconfirmed sends included, and the key of the last one. */
  rowCount: number;
  lastRowKey: string | undefined;
  currentUserId: string | undefined;
  /** The panel is being taken to a linked reply (UL-841): that scroll is the only one. */
  isSeekingReply: boolean;
}

interface ThreadFollow {
  scrollerRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  /** Replies of other people below a reader who is not at the end; 0 while the panel follows. */
  newCount: number;
  endLoad: 'idle' | 'loading' | 'failed';
  /** To the end of the thread, reading what is not loaded; the focus goes to the last reply. */
  goToEnd: () => void;
  /** The reader has just sent a reply here: it is shown, wherever they were. */
  followOwnSend: () => void;
  /** The reader asked for the next page: they read on from where they are. */
  stayInPlace: () => void;
}

/**
 * Keeps the thread panel at its end for a reader who is there, and counts the new replies for one
 * who is not (UL-851). The rules are in `thread-follow.ts`. One panel shows one thread: the panel is
 * keyed by its root, so nothing here outlives a thread.
 */
export function useThreadFollow({
  channelId,
  rootId,
  root,
  replies,
  hasNextPage,
  rowCount,
  lastRowKey,
  currentUserId,
  isSeekingReply,
}: ThreadFollowOptions): ThreadFollow {
  const queryClient = useQueryClient();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const isLoaded = root !== undefined;
  const replyCount = root?.thread?.replyCount ?? 0;

  // The ref answers events between two renders, the state renders the button.
  const followingRef = useRef(false);
  const [isFollowing, setIsFollowing] = useState(false);
  const [seenCount, setSeenCount] = useState<number | null>(null);
  // What the thread had when it opened is not news.
  if (isLoaded && seenCount === null) setSeenCount(replyCount);
  const [endLoad, setEndLoad] = useState<ThreadFollow['endLoad']>('idle');

  /** The thread as last rendered, for the events. */
  const shownRef = useRef<{
    rowCount: number;
    lastRowKey: string | undefined;
    replyCount: number;
    hasNextPage: boolean;
  } | null>(null);
  const seekingRef = useRef(isSeekingReply);
  const topRef = useRef(0);
  const pressedRef = useRef(false);
  /** A follow that waits for the end of a press. */
  const deferredRef = useRef(false);
  const focusLastRef = useRef(false);
  const mountedRef = useRef(false);
  const loadingRef = useRef(false);

  const setFollowing = useCallback((following: boolean) => {
    followingRef.current = following;
    if (!following) focusLastRef.current = false;
    setIsFollowing(following);
  }, []);

  /** Counts the replies as seen when the newest one is on screen. */
  const markSeen = useCallback(() => {
    const scroller = scrollerRef.current;
    const shown = shownRef.current;
    if (!scroller || !shown || !isNearEnd(scroller, shown.hasNextPage)) return;
    setSeenCount((seen) => Math.max(seen ?? 0, shown.replyCount));
  }, []);

  const scrollToEnd = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller || seekingRef.current) return;
    if (pressedRef.current) {
      deferredRef.current = true;
      return;
    }
    scroller.scrollTop = scroller.scrollHeight;
    topRef.current = scroller.scrollTop;
    markSeen();
  }, [markSeen]);

  /** The list or its viewport changed size, or what is loaded did. */
  const settle = useCallback(() => {
    const scroller = scrollerRef.current;
    const shown = shownRef.current;
    if (!scroller || !shown || seekingRef.current || followingRef.current) return;
    // Everything fits, or the reader's place has become the end: nothing has to move.
    const atEnd = isAtVeryEnd(scroller, shown.hasNextPage);
    setFollowing(atEnd);
    if (atEnd) markSeen();
  }, [markSeen, setFollowing]);

  /** Focuses the last reply, once the button that was pressed is about to go. */
  const focusLastReply = useCallback(() => {
    focusLastRef.current = false;
    const rows = contentRef.current?.querySelectorAll<HTMLElement>(
      '[data-message-id][tabindex="-1"]',
    );
    rows?.[rows.length - 1]?.focus({ preventScroll: true });
  }, []);

  const loadToEnd = useCallback(async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setEndLoad('loading');
    let result: ThreadFollow['endLoad'] = 'idle';
    try {
      await loadThreadToEnd(queryClient, channelId, rootId);
    } catch {
      result = 'failed';
    }
    loadingRef.current = false;
    if (!mountedRef.current) return;
    if (result === 'failed') focusLastRef.current = false;
    setEndLoad(result);
  }, [queryClient, channelId, rootId]);

  // Before the paint, so a reader at the end never sees the list without its newest reply.
  useLayoutEffect(() => {
    if (!isLoaded) return;
    const before = shownRef.current;
    const wasSeeking = seekingRef.current;
    shownRef.current = { rowCount, lastRowKey, replyCount, hasNextPage };
    seekingRef.current = isSeekingReply;
    if (isSeekingReply) {
      followingRef.current = false;
      focusLastRef.current = false;
      return;
    }
    if (wasSeeking) topRef.current = scrollerRef.current?.scrollTop ?? 0;
    if (!followingRef.current) {
      settle();
      return;
    }
    if (before?.rowCount !== rowCount || before.lastRowKey !== lastRowKey) scrollToEnd();
    else markSeen();
    // A thread longer than its page, read again, comes back without its newest replies.
    if (hasNextPage && before?.hasNextPage === false) void loadToEnd();
    if (focusLastRef.current && !hasNextPage) {
      // Only if the reader has not taken the focus elsewhere while the replies were read.
      const active = document.activeElement;
      if (active === null || active.contains(scrollerRef.current) || active.matches(':disabled')) {
        focusLastReply();
      } else {
        focusLastRef.current = false;
      }
    }
  }, [
    isLoaded,
    rowCount,
    lastRowKey,
    replyCount,
    hasNextPage,
    isSeekingReply,
    setFollowing,
    settle,
    scrollToEnd,
    markSeen,
    loadToEnd,
    focusLastReply,
  ]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return undefined;
    mountedRef.current = true;

    const onScroll = () => {
      const previousTop = topRef.current;
      topRef.current = scroller.scrollTop;
      const shown = shownRef.current;
      if (!shown || seekingRef.current) return;
      const follows = followsAfterScroll({
        wasFollowing: followingRef.current,
        previousTop,
        metrics: scroller,
        hasNextPage: shown.hasNextPage,
      });
      if (follows !== followingRef.current) setFollowing(follows);
      if (follows) markSeen();
    };

    // What the reader presses must stay under the pointer until the click has reached it.
    let release: ReturnType<typeof setTimeout> | undefined;
    const onPress = (event: PointerEvent) => {
      // A press on the scrollbar goes to the scroller itself and may end without an event.
      if (event.button !== 0 || event.target === scroller) return;
      clearTimeout(release);
      pressedRef.current = true;
    };
    const onRelease = () => {
      if (!pressedRef.current) return;
      clearTimeout(release);
      release = setTimeout(() => {
        pressedRef.current = false;
        const deferred = deferredRef.current;
        deferredRef.current = false;
        if (deferred && followingRef.current) scrollToEnd();
      }, RELEASE_MS);
    };

    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('pointerdown', onPress, { capture: true, passive: true });
    for (const type of RELEASE_EVENTS) window.addEventListener(type, onRelease, { capture: true });

    // A growing composer or the phone's keyboard takes height from the list, a late picture makes a
    // reply taller, and nothing scrolls then.
    const observer =
      typeof ResizeObserver === 'undefined' // jsdom
        ? undefined
        : new ResizeObserver(() => {
            if (followingRef.current) scrollToEnd();
            else settle();
          });
    observer?.observe(scroller);
    observer?.observe(content);

    return () => {
      mountedRef.current = false;
      pressedRef.current = false;
      clearTimeout(release);
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('pointerdown', onPress, { capture: true });
      for (const type of RELEASE_EVENTS) {
        window.removeEventListener(type, onRelease, { capture: true });
      }
      observer?.disconnect();
    };
  }, [markSeen, scrollToEnd, setFollowing, settle]);

  const followOwnSend = useCallback(() => {
    if (seekingRef.current) return;
    setFollowing(true);
    scrollToEnd();
  }, [scrollToEnd, setFollowing]);

  const goToEnd = useCallback(() => {
    followOwnSend();
    if (shownRef.current?.hasNextPage) {
      focusLastRef.current = true;
      void loadToEnd();
    } else {
      focusLastReply();
    }
  }, [focusLastReply, followOwnSend, loadToEnd]);

  const stayInPlace = useCallback(() => {
    setFollowing(false);
  }, [setFollowing]);

  const isAway = isLoaded && !isSeekingReply && (!isFollowing || hasNextPage);
  return {
    scrollerRef,
    contentRef,
    newCount: isAway
      ? newReplyCount(replyCount, seenCount ?? replyCount, replies, currentUserId)
      : 0,
    endLoad,
    goToEnd,
    followOwnSend,
    stayInPlace,
  };
}
